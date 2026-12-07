/*
 A joined VM: the files and the shell of a VM that another Pi process keeps, as this process's Guest reaches
 them. Gondolin's attach IPC carries shell commands and nothing else, so a joiner serves what its own process
 can and asks the owner's VM for the rest. The configured mounts — the workspace, the read-only directories,
 the overlay lower layers — are host directories: the joiner serves them from the host through the plan's
 providers, as the owner's VM serves them to the owner, read-only ones refusing writes the same way. Every other
 guest path exists in the owner's VM alone (its system files, /tmp, an overlay's merged view), so a file
 operation there becomes one of the shell commands Gondolin's own file operations run for it.

 The commands share one attachment to the owner's Gondolin session, multiplexed by request id. Output flows
 under the owner's credit window: a command announces a window and grants credit back as its output arrives,
 so it completes even when nobody reads that output. An attachment ends when the owner's VM goes or this
 process detaches; what was in flight fails then, and nothing reaches the owner's VM anymore.
*/

import { constants } from "node:fs";
import {
	type connectToSession,
	type IpcClientCallbacks,
	normalizeVfsPath,
	type SessionEntry,
	type VirtualProvider,
} from "@earendil-works/gondolin";
import type { GuestIo } from "./guest.ts";
import type { GondolinMounts } from "./mounts.ts";
import type { AcquiredVm } from "./peers.ts";

type SessionConnection = ReturnType<typeof connectToSession>;
/** A request to the owner's session, and an answer it sends back. */
type SessionMessage = Parameters<SessionConnection["send"]>[0];
type SessionAnswer = Parameters<IpcClientCallbacks["onJson"]>[0];
type ExecOptions = NonNullable<Parameters<GuestIo["exec"]>[1]>;
type OutputEvent = { stream: "stdout" | "stderr"; data: Buffer };
type Stream = OutputEvent["stream"];
/** A started command: what `GuestIo` consumes, with both streams told apart for the file operations. */
type AttachedProcess = ReturnType<GuestIo["exec"]> & { events(): AsyncIterable<OutputEvent> };

/** Gondolin's credit window for the output of one command, per stream, and the batch in which credit goes back. */
const WINDOW_BYTES = 256 * 1024;
const WINDOW_UPDATE_BYTES = 32 * 1024;
/** Stdin in Gondolin's chunk size, within the limit for one stdin message. */
const STDIN_CHUNK_BYTES = 32 * 1024;
/** Stdin sent to one command. A bigger file is written in parts, each after the guest took the one before. */
const WRITE_PART_BYTES = 4 * 1024 * 1024;
/** Error codes the session reports without ending the command, whose request id then stays taken until it exits. */
const NON_TERMINAL_ERROR_CODES = new Set(["stdin_backpressure", "stdin_chunk_too_large"]);

// The commands Gondolin's own file operations run in the guest, with the guest path as a positional argument.
const ACCESS_SCRIPT = [
	"set -eu",
	'entry="$1"',
	'[ -e "$entry" ]',
	'if [ "$2" = "1" ]; then [ -r "$entry" ]; fi',
	'if [ "$3" = "1" ]; then [ -w "$entry" ]; fi',
	'if [ "$4" = "1" ]; then [ -x "$entry" ]; fi',
].join("\n");
const MKDIR_SCRIPT = [
	"set -eu",
	'entry="$1"',
	'if [ "$2" = "1" ]; then mkdir -p "$entry"; else mkdir "$entry"; fi',
].join("\n");
const LIST_SCRIPT = ["set -eu", 'entry="$1"', '[ -d "$entry" ]', 'exec /bin/ls -1A -- "$entry"'].join("\n");
const STAT_SCRIPT = ["set -eu", 'entry="$1"', '[ -e "$entry" ]', 'if [ -d "$entry" ]; then echo directory; fi'].join(
	"\n",
);
const READ_SCRIPT = ["set -eu", 'entry="$1"', 'exec /bin/cat -- "$entry"'].join("\n");
const WRITE_SCRIPT = [
	"set -eu",
	'entry="$1"',
	'if [ "$2" = "append" ]; then cat >> "$entry"; else cat > "$entry"; fi',
].join("\n");

function abortError(): Error {
	return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

function closedError(error: Error | undefined): Error {
	return new Error(`The Gondolin session is closed${error ? `: ${error.message}` : ""}`, { cause: error });
}

/** Output of a command that never ran: the stream ends with the failure at once. */
function noOutput(error: Error): AsyncIterable<OutputEvent> {
	return {
		[Symbol.asyncIterator]: () => ({ next: () => Promise.reject<IteratorResult<OutputEvent>>(error) }),
	};
}

/** A process handle for a command that never ran, as a closed or lost VM hands back. */
function failedProcess(error: Error): AttachedProcess {
	const rejected = Promise.reject<{ exitCode: number | null }>(error);
	rejected.catch(() => {});
	return Object.assign(rejected, {
		events: () => noOutput(error),
		output: async function* () {
			for await (const chunk of noOutput(error)) yield { data: chunk.data };
		},
	});
}

/** What running a command in the owner's VM ended with. */
type GuestCommand = { exitCode: number; stdout: Buffer; stderr: Buffer };

/** The command's own account of what went wrong with a file operation, as Gondolin's file operations report it. */
function guestFailure(operation: string, guestPath: string, command: GuestCommand): Error {
	const detail = command.stderr.toString("utf8").trim() || `exit ${command.exitCode}`;
	return new Error(`failed to ${operation} guest path '${guestPath}': ${detail}`);
}

function exitCodeOf(exitCode: number | null): number {
	return exitCode ?? 1;
}

function splitLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

/** One command in the owner's VM: its request, its output under the credit window, and how it ended. */
class Command {
	private readonly credit: Record<Stream, number> = { stdout: WINDOW_BYTES, stderr: WINDOW_BYTES };
	private readonly toGrant: Record<Stream, number> = { stdout: 0, stderr: 0 };
	private readonly events: OutputEvent[] = [];
	private consumer: (() => void) | undefined;
	private consuming = false;
	private state: "running" | "exited" | "failed" = "running";
	private failure: Error | undefined;
	/** Abandoned by its caller: its result is settled and its output dropped, while the guest still runs it. */
	private abandoned = false;
	private signal: AbortSignal | undefined;
	private onAbort: (() => void) | undefined;
	private readonly settled = Promise.withResolvers<{ exitCode: number | null }>();

	private readonly id: number;
	private readonly send: (message: SessionMessage) => void;

	constructor(id: number, send: (message: SessionMessage) => void) {
		this.id = id;
		this.send = send;
		// A caller that learns of the failure from its output never awaits the result.
		this.settled.promise.catch(() => {});
	}

	start(command: string[], options: ExecOptions & { stdin?: Buffer }): void {
		const { stdin, signal } = options;
		const env = options.env && Object.entries(options.env).map(([key, value]) => `${key}=${value}`);
		this.send({
			type: "exec",
			id: this.id,
			cmd: command[0],
			argv: command.length > 1 ? command.slice(1) : undefined,
			cwd: options.cwd,
			env: env?.length ? env : undefined,
			stdin: stdin ? true : undefined,
			stdout_window: WINDOW_BYTES,
			stderr_window: WINDOW_BYTES,
		});
		for (let offset = 0; stdin && offset < stdin.length; offset += STDIN_CHUNK_BYTES) {
			const chunk = stdin.subarray(offset, offset + STDIN_CHUNK_BYTES);
			this.send({ type: "stdin", id: this.id, data: chunk.toString("base64") });
		}
		if (stdin) this.send({ type: "stdin", id: this.id, eof: true });
		if (signal) {
			this.signal = signal;
			this.onAbort = () => this.abandon(abortError());
			signal.addEventListener("abort", this.onAbort, { once: true });
		}
	}

	/** The process handle the Guest's shell and file operations consume. */
	process(): AttachedProcess {
		return Object.assign(this.settled.promise, {
			events: this.outputEvents.bind(this),
			output: this.dataOnly.bind(this),
		});
	}

	receive(stream: Stream, data: Buffer): void {
		this.credit[stream] -= data.length;
		this.toGrant[stream] += data.length;
		if (!this.abandoned) this.events.push({ stream, data });
		// Credit goes back as output arrives, whether or not anyone reads it: the guest never waits on a command
		// nobody streams. The batches only keep the session from carrying a message per frame.
		if (this.toGrant[stream] >= WINDOW_UPDATE_BYTES || this.credit[stream] <= 0) this.grant();
		this.wake();
	}

	/** The guest exited the command: nothing more comes, and its request id is free for the next one. */
	finish(exitCode: number | null): void {
		if (this.state !== "running") return;
		this.settled.resolve({ exitCode });
		this.end("exited");
	}

	/** The command failed, as the session said or because its attachment ended: its caller learns why. */
	fail(error: Error): void {
		if (this.state !== "running") return;
		this.failure = error;
		this.settled.reject(error);
		this.end("failed");
	}

	private abandon(error: Error): void {
		this.abandoned = true;
		this.fail(error);
		// Only the guest still runs it; what it prints interests nobody here.
		this.events.length = 0;
	}

	private grant(): void {
		const { stdout, stderr } = this.toGrant;
		if (stdout <= 0 && stderr <= 0) return;
		this.credit.stdout += stdout;
		this.credit.stderr += stderr;
		this.toGrant.stdout = 0;
		this.toGrant.stderr = 0;
		this.send({
			type: "exec_window",
			id: this.id,
			stdout: stdout > 0 ? stdout : undefined,
			stderr: stderr > 0 ? stderr : undefined,
		});
	}

	private end(state: "exited" | "failed"): void {
		this.state = state;
		if (this.signal && this.onAbort) this.signal.removeEventListener("abort", this.onAbort);
		// Output nobody asked for is freed with the command that produced it.
		if (!this.consuming) this.events.length = 0;
		this.wake();
	}

	private wake(): void {
		const consumer = this.consumer;
		this.consumer = undefined;
		consumer?.();
	}

	private async *outputEvents(): AsyncGenerator<OutputEvent> {
		this.consuming = true;
		for (;;) {
			const next = this.events.shift();
			if (next) {
				yield next;
				continue;
			}
			if (this.state === "failed") throw this.failure;
			if (this.state === "exited") return;
			await new Promise<void>((resolve) => {
				this.consumer = resolve;
			});
		}
	}

	/** Both streams as one sequence, which is what a shell's consumer shows. */
	private async *dataOnly(): AsyncGenerator<{ data: Buffer }> {
		for await (const chunk of this.outputEvents()) yield { data: chunk.data };
	}
}

/** One attachment to the owner's Gondolin session: the commands of this process in its VM, by request id. */
class SessionCommands {
	private readonly commands = new Map<number, Command>();
	private nextId = 0;
	private send: (message: SessionMessage) => void = () => {};
	private why: Error | undefined;
	private connectedOnce = false;
	private readonly connected = Promise.withResolvers<boolean>();
	/** Settles when the attachment ended, because the owner's VM went or this process detached. */
	private readonly ended = Promise.withResolvers<void>();
	/** Rejects with why the attachment ended; a promise raced against work that must not outlive it. */
	private readonly unreachable: Promise<never>;

	constructor() {
		this.unreachable = this.ended.promise.then(() => {
			throw this.why;
		});
		this.unreachable.catch(() => {});
	}

	get lost(): Promise<unknown> {
		return this.ended.promise;
	}

	/** Why the attachment ended, once it did: nothing is sent, and nothing running settles as if it had. */
	get endedBy(): Error | undefined {
		return this.why;
	}

	/** Rejects when the attachment ends: raced against work that must not outlive it. */
	get closing(): Promise<never> {
		return this.unreachable;
	}

	attach(send: (message: SessionMessage) => void): void {
		this.send = send;
	}

	callbacks(): IpcClientCallbacks {
		return {
			onConnect: () => {
				this.connectedOnce = true;
				this.connected.resolve(true);
			},
			onJson: (message) => this.handle(message),
			onBinary: (frame) => this.handleFrame(frame),
			onClose: (error) => this.end(closedError(error)),
		};
	}

	/** Whether the socket connected: a joiner that cannot connect reports a closed attachment instead. */
	async connects(): Promise<boolean> {
		return this.connected.promise;
	}

	exec(command: string[], options: ExecOptions & { stdin?: Buffer } = {}): AttachedProcess {
		if (command.length === 0) throw new Error("command array must include the executable");
		const failure = this.why ?? (options.signal?.aborted ? abortError() : undefined);
		if (failure) return failedProcess(failure);
		const id = this.allocateId();
		const started = new Command(id, this.send);
		this.commands.set(id, started);
		started.start(command, options);
		return started.process();
	}

	/** This process stops using the VM: what is in flight fails, and nothing more is sent. */
	detach(): void {
		this.end(new Error("Detached from the VM another Pi process keeps"));
	}

	private allocateId(): number {
		for (;;) {
			const id = this.nextId;
			this.nextId = (this.nextId + 1) >>> 0;
			// The id of an abandoned command stays taken until the guest is done with it.
			if (!this.commands.has(id)) return id;
		}
	}

	private handle(message: SessionAnswer): void {
		switch (message.type) {
			// The relay forwards the owner's VM state as it sees it; nothing here waits for it.
			case "status":
			case "snapshot_response":
				return;
			case "exec_response": {
				const command = this.commands.get(message.id);
				this.commands.delete(message.id);
				command?.finish(message.exit_code);
				return;
			}
			case "error": {
				const error = new Error(`error ${message.code}: ${message.message}`);
				if (message.id === undefined) {
					for (const command of this.commands.values()) command.fail(error);
					this.commands.clear();
					return;
				}
				const command = this.commands.get(message.id);
				if (!command) return;
				command.fail(error);
				if (!NON_TERMINAL_ERROR_CODES.has(message.code)) this.commands.delete(message.id);
			}
		}
	}

	private handleFrame(frame: Buffer): void {
		// Output of a command this process no longer asks about is dropped; it followed that command's exit.
		if (frame.length < 5) return;
		const command = this.commands.get(frame.readUInt32BE(1));
		command?.receive(frame.readUInt8(0) === 1 ? "stdout" : "stderr", frame.subarray(5));
	}

	private end(error: Error): void {
		if (this.why) return;
		this.why = error;
		if (!this.connectedOnce) this.connected.resolve(false);
		for (const command of this.commands.values()) command.fail(error);
		this.commands.clear();
		this.ended.resolve();
	}
}

/** A configured mount as a joiner reaches it: the provider behind it and the host path below the mount point. */
type HostMount = { provider: VirtualProvider; path: string };

/** The mount a guest path is on, the longest mount point first; no mount means the owner's VM is asked. */
function hostMount(
	mountPoints: readonly string[],
	mounts: Record<string, VirtualProvider>,
	guestPath: string,
): HostMount | undefined {
	const normalized = normalizeVfsPath(guestPath);
	const mountPoint = mountPoints.find((candidate) => pathIsBelow(normalized, candidate));
	if (!mountPoint) return undefined;
	const below = normalized.slice(mountPoint.length);
	return { provider: mounts[mountPoint], path: below.startsWith("/") ? below : `/${below}` };
}

function pathIsBelow(guestPath: string, root: string): boolean {
	return guestPath === root || guestPath.startsWith(root === "/" ? "/" : `${root}/`);
}

/**
 * A VM another Pi process keeps, for the tools and shell commands of this one. `undefined` when the session
 * cannot be connected to, because its VM is already gone.
 */
export async function joinVm(
	session: SessionEntry,
	plan: GondolinMounts,
	connect: typeof connectToSession,
): Promise<AcquiredVm | undefined> {
	const commands = new SessionCommands();
	const connection = connect(session.socketPath, commands.callbacks());
	commands.attach(connection.send);
	if (!(await commands.connects())) {
		connection.close();
		return undefined;
	}
	const mountPoints = Object.keys(plan.mounts).sort((left, right) => right.length - left.length);
	const closing = commands.closing;

	/** Work that must not outlive the attachment: it fails with why the attachment ended instead. */
	function within<T>(work: () => Promise<T>): Promise<T> {
		const endedBy = commands.endedBy;
		return endedBy ? Promise.reject(endedBy) : Promise.race([work(), closing]);
	}

	/** A file operation on the mount it is configured as, or in the owner's VM when no mount holds it. */
	function serve<T>(
		guestPath: string,
		signal: AbortSignal | undefined,
		host: (mount: HostMount) => Promise<T>,
		guest: () => Promise<T>,
	): Promise<T> {
		const mount = hostMount(mountPoints, plan.mounts, guestPath);
		return within(() => {
			if (signal?.aborted) return Promise.reject(abortError());
			return mount ? host(mount) : guest();
		});
	}

	/** Runs one of the scripts above in the owner's VM, with what it printed. */
	async function run(
		script: string,
		args: string[],
		options?: { signal?: AbortSignal },
		stdin?: Buffer,
	): Promise<GuestCommand> {
		const proc = commands.exec(["/bin/sh", "-c", script, "sh", ...args], { ...options, stdin });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		for await (const chunk of proc.events()) (chunk.stream === "stdout" ? stdout : stderr).push(chunk.data);
		const { exitCode } = await proc;
		return { exitCode: exitCodeOf(exitCode), stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
	}

	async function readHost(mount: HostMount, encoding: BufferEncoding | null): Promise<string | Buffer> {
		const handle = await mount.provider.open(mount.path, "r");
		try {
			return await handle.readFile(encoding ? { encoding } : undefined);
		} finally {
			await handle.close();
		}
	}

	async function writeHost(mount: HostMount, data: Buffer): Promise<void> {
		const handle = await mount.provider.open(mount.path, "w");
		try {
			await handle.writeFile(data);
		} finally {
			await handle.close();
		}
	}

	async function accessHost(mount: HostMount, mode: number | undefined): Promise<void> {
		if (mount.provider.access) return mount.provider.access(mount.path, mode);
		await mount.provider.stat(mount.path);
	}

	async function mkdirHost(mount: HostMount, recursive: boolean | undefined): Promise<void> {
		await mount.provider.mkdir(mount.path, { recursive });
	}

	async function readFile(
		filePath: string,
		options?: { encoding?: BufferEncoding | null; signal?: AbortSignal },
	): Promise<string | Buffer> {
		const encoding = options?.encoding ?? null;
		const content = await serve(
			filePath,
			options?.signal,
			(mount) => readHost(mount, encoding),
			async () => {
				const command = await run(READ_SCRIPT, [filePath], options);
				if (command.exitCode !== 0) throw guestFailure("read", filePath, command);
				return command.stdout;
			},
		);
		return encoding ? (typeof content === "string" ? content : content.toString(encoding)) : content;
	}

	const fs: GuestIo["fs"] = {
		access: (filePath, options) =>
			serve(
				filePath,
				undefined,
				(mount) => accessHost(mount, options?.mode),
				async () => {
					const readable = options?.mode && options.mode & constants.R_OK ? "1" : "0";
					const writable = options?.mode && options.mode & constants.W_OK ? "1" : "0";
					const executable = options?.mode && options.mode & constants.X_OK ? "1" : "0";
					const command = await run(ACCESS_SCRIPT, [filePath, readable, writable, executable]);
					if (command.exitCode !== 0) throw guestFailure("access", filePath, command);
				},
			),
		readFile: readFile as GuestIo["fs"]["readFile"],
		writeFile: (filePath, data, options) => {
			const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, options?.encoding ?? "utf8");
			return serve(
				filePath,
				undefined,
				(mount) => writeHost(mount, payload),
				async () => {
					const parts = Math.max(1, Math.ceil(payload.length / WRITE_PART_BYTES));
					for (let part = 0; part < parts; part++) {
						const mode = part === 0 ? "write" : "append";
						const chunk = payload.subarray(part * WRITE_PART_BYTES, (part + 1) * WRITE_PART_BYTES);
						const command = await run(WRITE_SCRIPT, [filePath, mode], undefined, chunk);
						if (command.exitCode !== 0) throw guestFailure("write", filePath, command);
					}
				},
			);
		},
		mkdir: (dirPath, options) =>
			serve(
				dirPath,
				undefined,
				(mount) => mkdirHost(mount, options?.recursive),
				async () => {
					const command = await run(MKDIR_SCRIPT, [dirPath, options?.recursive ? "1" : "0"]);
					if (command.exitCode !== 0) throw guestFailure("create directory at", dirPath, command);
				},
			),
		stat: (filePath, options) =>
			serve(
				filePath,
				options?.signal,
				(mount) => mount.provider.stat(mount.path),
				async () => {
					const command = await run(STAT_SCRIPT, [filePath], options);
					if (command.exitCode !== 0) throw guestFailure("stat", filePath, command);
					const directory = command.stdout.toString("utf8").trim() === "directory";
					return { isDirectory: () => directory };
				},
			),
		listDir: (dirPath, options) =>
			serve(
				dirPath,
				options?.signal,
				async (mount) => {
					const entries = await mount.provider.readdir(mount.path);
					return entries.map((entry) => (typeof entry === "string" ? entry : entry.name));
				},
				async () => {
					const command = await run(LIST_SCRIPT, [dirPath], options);
					if (command.exitCode !== 0) throw guestFailure("list", dirPath, command);
					return splitLines(command.stdout.toString("utf8"));
				},
			),
	};

	return {
		id: session.id,
		fs,
		exec: (command, options) => commands.exec(command, options),
		lost: commands.lost,
		close: async () => {
			commands.detach();
			connection.close();
		},
	};
}
