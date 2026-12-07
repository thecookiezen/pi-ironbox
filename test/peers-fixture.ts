// Test doubles for the VM that Pi processes keep for each other.
//
// `fakeAcquireVm` stands in for the `acquireVm` dependency of the extension wiring. It decides who boots and who
// joins as the real registry does, but in memory: one kept VM at a time, an owner's handle that withdraws the VM
// when it is closed, a joiner's handle that only detaches, and a crash that ends what joiners can reach.
//
// `fakeSessions` speaks Gondolin's session IPC from the owner's side, for the real peers module: sessions that
// `findSession` lists and `connectToSession` reaches, a guest that answers exec requests with scripted output,
// and the credit window the sandbox applies to the output it sends.

import type { connectToSession, IpcClientCallbacks, SessionEntry, VM } from "@earendil-works/gondolin";
import { expect, vi } from "vitest";
import type { GuestIo } from "../src/guest.ts";
import type { GondolinMounts } from "../src/mounts.ts";
import { recordingGuest } from "./guest-fixture.ts";

/** What the wiring asks for: a VM for this workspace, booted from this plan. */
export type AcquireVmRequest = { workspacePath: string; plan: GondolinMounts };

/**
 * What `acquireVm` hands back: this process's own VM, or one another Pi process keeps for the workspace. A
 * joined VM's `close` only detaches from it. The files and the shell are reachable as `GuestIo` defines them.
 */
export type AcquiredVm = GuestIo & {
	close(): Promise<void>;
	/** Settles once the VM is no longer reachable, because the process keeping it exited. */
	lost: Promise<unknown>;
};

export type AcquireVm = (request: AcquireVmRequest, boot: () => Promise<VM>) => Promise<AcquiredVm>;

/**
 * What a VM is booted for, as far as sharing it goes: the workspace and every part of the plan but the provider
 * instances, which each process builds for itself.
 */
export function planIdentity(request: AcquireVmRequest): string {
	const { mounts: _mounts, ...plan } = request.plan;
	const sorted = (_key: string, value: unknown) =>
		value !== null && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
			: value;
	return JSON.stringify({ workspacePath: request.workspacePath, plan }, sorted);
}

/** Polls `condition` until it holds, so that a test waits for what it expects instead of a fixed time. */
export async function until(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
	expect(condition()).toBe(true);
}

/** A promise's outcome as a value: what it rejected with, or "resolved". Attached at once, so nothing is unhandled. */
export function outcomeOf(promise: PromiseLike<unknown>): Promise<unknown> {
	return Promise.resolve(promise).then(
		() => "resolved",
		(error: unknown) => error,
	);
}

/** What `work` ends with when it fails: the error it throws, or the one its promise rejects with. */
export function failureOf(work: () => unknown): Promise<unknown> {
	return Promise.resolve()
		.then(work)
		.then(
			() => "resolved",
			(error: unknown) => error,
		);
}

/** Waits for `promise` and fails the test when it is still pending after `ms`. */
export async function settles(promise: PromiseLike<unknown>, ms = 2000): Promise<unknown> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("The promise is still pending")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** What awaiting a command gives, as `GuestIo.exec` promises it. */
type ExecOutcome = { exitCode: number | null };

/** A rejection that is handled even when nobody awaits it, as a closed VM's operations return. */
function rejected<T>(error: Error): Promise<T> {
	const promise = Promise.reject<T>(error);
	promise.catch(() => {});
	return promise;
}

/** The registry and the election, in memory: who boots, who joins, and what a crash leaves. */
export function fakeAcquireVm() {
	type Kept = { identity: string; vm: VM; gone: Promise<void>; end(): void };
	let kept: Kept | undefined;
	/** Every close of a joined handle: a joiner detaches and leaves the VM to its owner. */
	const detached = vi.fn();
	const closed = () => new Error("The Gondolin session is closed");
	const never = new Promise<void>(() => {});

	const acquireVm = vi.fn<AcquireVm>(async (request, boot) => {
		if (kept?.identity === planIdentity(request)) return joined(kept);
		const vm = await boot();
		let end!: () => void;
		kept = {
			identity: planIdentity(request),
			vm,
			gone: new Promise<void>((resolve) => {
				end = resolve;
			}),
			end,
		};
		return {
			id: vm.id,
			fs: vm.fs,
			exec: vm.exec,
			lost: never,
			close: async () => {
				// Withdrawn before the VM goes, so that the next process boots instead of joining a closing VM.
				if (kept?.vm === vm) kept = undefined;
				end();
				await vm.close();
			},
		};
	});

	function joined(target: Kept): AcquiredVm {
		const io = target.vm as unknown as GuestIo;
		let reachable = true;
		const gone = target.gone.then(() => {
			reachable = false;
			throw closed();
		});
		gone.catch(() => {});
		const guard = <T>(work: () => Promise<T>): Promise<T> =>
			reachable ? Promise.race([work(), gone]) : rejected(closed());
		return {
			id: target.vm.id,
			fs: {
				access: (filePath, options) => guard(() => io.fs.access(filePath, options)),
				readFile: ((filePath: string, options?: { encoding?: BufferEncoding | null; signal?: AbortSignal }) =>
					guard(() => io.fs.readFile(filePath, options as { encoding: "utf8" }))) as GuestIo["fs"]["readFile"],
				writeFile: (filePath, data, options) => guard(() => io.fs.writeFile(filePath, data, options)),
				mkdir: (dirPath, options) => guard(() => io.fs.mkdir(dirPath, options)),
				stat: (filePath, options) => guard(() => io.fs.stat(filePath, options)),
				listDir: (dirPath, options) => guard(() => io.fs.listDir(dirPath, options)),
			},
			exec: (command, options) => {
				const proc = reachable ? io.exec(command, options) : undefined;
				const guarded = proc ? Promise.race<ExecOutcome>([proc, gone]) : rejected<ExecOutcome>(closed());
				return Object.assign(guarded, {
					output: async function* () {
						if (!proc) throw closed();
						yield* proc.output();
					},
				});
			},
			lost: target.gone,
			close: async () => {
				detached();
			},
		};
	}

	return {
		acquireVm,
		detached,
		/** The VM kept for a workspace and plan while a live owner booted one. */
		kept: () => kept?.vm,
		/** The process keeping the VM exits without a word: nothing is left to join and joined handles fail. */
		crash: () => {
			const current = kept;
			kept = undefined;
			current?.end();
		},
	};
}

// Gondolin's default credit window for the output of one exec, in bytes.
const DEFAULT_WINDOW_BYTES = 256 * 1024;
const FRAME_BYTES = 64 * 1024;

export type SessionConnection = ReturnType<typeof connectToSession>;
export type SessionMessage = Parameters<SessionConnection["send"]>[0];
export type ExecRequest = Extract<SessionMessage, { type: "exec" }>;

/**
 * How the guest answers one exec: a scripted exit code with output, a hang, or a refusal. A joiner that grants
 * no credit sees the output only up to the window it announced.
 */
export type ExecAnswer =
	| { exitCode: number; stdout?: string; stderr?: string }
	| { hang: true }
	| { error: { code: string; message: string } };

type Attachment = {
	callbacks: IpcClientCallbacks;
	/** Everything the joiner sent over this attachment, in order. */
	sent: SessionMessage[];
	/** Output credit per exec id, in bytes, as the joiner announced and granted it. */
	credits: Map<number, { stdout: number; stderr: number }>;
	waiting: Set<() => void>;
};

/** One VM's Gondolin session, as a joiner reaches it. */
export type FakeSession = {
	entry: SessionEntry;
	/** How the guest answers exec requests. */
	answer: (request: ExecRequest) => ExecAnswer;
	/** The attachments that are open, one per joiner that connected. */
	attachments: Attachment[];
	/** Every exec request any attachment sent, in the order they arrived. */
	execs: ExecRequest[];
};

/** A VM an owner boots in a test: a recording guest behind `id`, `fs`, `exec`, and `close`, with a Gondolin session. */
export type FakeVm = { vm: VM; guest: ReturnType<typeof recordingGuest>; entry: SessionEntry; session: FakeSession };

/** Gondolin's session registry and attach IPC, faked at the two functions the production wiring injects. */
export function fakeSessions() {
	const sessions = new Map<string, { state: FakeSession; open: boolean }>();

	/** Registers a VM's session as Gondolin does when the VM starts: listed and attachable from then on. */
	function register(id: string, label?: string): FakeSession {
		const entry: SessionEntry = {
			id,
			pid: process.pid,
			socketPath: `/gondolin-sessions/${id}.sock`,
			createdAt: new Date().toISOString(),
			label,
			alive: true,
		};
		const state: FakeSession = { entry, answer: () => ({ exitCode: 0 }), attachments: [], execs: [] };
		sessions.set(id, { state, open: true });
		return state;
	}

	function window(value: number | undefined): number {
		return typeof value === "number" && Number.isInteger(value) && value > 0
			? Math.min(value, 0xffffffff)
			: DEFAULT_WINDOW_BYTES;
	}

	/** Sends `data` in frames the sandbox would: no more than the joiner has credited. */
	async function send(
		attachment: Attachment,
		id: number,
		tag: 1 | 2,
		data: Buffer,
		credits: { stdout: number; stderr: number },
		stream: "stdout" | "stderr",
	): Promise<void> {
		for (let offset = 0; offset < data.length; ) {
			while (credits[stream] <= 0) await new Promise<void>((resolve) => attachment.waiting.add(resolve));
			const length = Math.min(FRAME_BYTES, data.length - offset, credits[stream]);
			const frame = Buffer.alloc(5 + length);
			frame.writeUInt8(tag, 0);
			frame.writeUInt32BE(id, 1);
			data.copy(frame, 5, offset, offset + length);
			attachment.callbacks.onBinary(frame);
			credits[stream] -= length;
			offset += length;
		}
	}

	function serve(state: FakeSession, attachment: Attachment, request: ExecRequest): void {
		const credits = { stdout: window(request.stdout_window), stderr: window(request.stderr_window) };
		attachment.credits.set(request.id, credits);
		void (async () => {
			const answer = await state.answer(request);
			if ("error" in answer) {
				attachment.callbacks.onJson({
					type: "error",
					id: request.id,
					code: answer.error.code,
					message: answer.error.message,
				});
				return;
			}
			if ("hang" in answer) return;
			await send(attachment, request.id, 1, Buffer.from(answer.stdout ?? ""), credits, "stdout");
			await send(attachment, request.id, 2, Buffer.from(answer.stderr ?? ""), credits, "stderr");
			attachment.callbacks.onJson({ type: "exec_response", id: request.id, exit_code: answer.exitCode });
			attachment.credits.delete(request.id);
		})();
	}

	const findSession = vi.fn(async (query: string): Promise<SessionEntry | null> => {
		const session = sessions.get(query);
		return session ? { ...session.state.entry, alive: session.open } : null;
	});

	const connectToSession = vi.fn((socketPath: string, callbacks: IpcClientCallbacks): SessionConnection => {
		const found = [...sessions.values()].find(
			(session) => session.open && session.state.entry.socketPath === socketPath,
		);
		// As the real client reports a socket it cannot connect to.
		if (!found) {
			queueMicrotask(() => callbacks.onClose(new Error(`connect ENOENT ${socketPath}`)));
			return { send: () => {}, close: () => {} };
		}
		const { state } = found;
		const attachment: Attachment = { callbacks, sent: [], credits: new Map(), waiting: new Set() };
		state.attachments.push(attachment);
		let open = true;
		callbacks.onConnect?.();
		return {
			send(message) {
				if (!open) return;
				attachment.sent.push(message);
				// The relay connects to the sandbox for the first request and forwards what it says from then on;
				// a joiner did not ask for the sandbox's status.
				if (attachment.sent.length === 1) callbacks.onJson({ type: "status", state: "running" });
				if (message.type === "exec") {
					state.execs.push(message);
					serve(state, attachment, message);
				}
				if (message.type === "exec_window") {
					const credits = attachment.credits.get(message.id);
					if (!credits) return;
					credits.stdout += message.stdout ?? 0;
					credits.stderr += message.stderr ?? 0;
					for (const wake of attachment.waiting) wake();
					attachment.waiting.clear();
				}
			},
			// The real client's close ends the socket without a callback; only the other end's exit calls onClose.
			close() {
				if (!open) return;
				open = false;
				state.attachments = state.attachments.filter((other) => other !== attachment);
			},
		};
	});

	return {
		gondolin: { findSession, connectToSession },
		/** A VM with a registered session, as Gondolin registers one when its VM starts. */
		vm(id: string, label?: string): FakeVm {
			const session = register(id, label);
			const guest = recordingGuest();
			return {
				vm: { ...guest.io, id, close: guest.close } as unknown as VM,
				guest,
				entry: session.entry,
				session,
			};
		},
		/** Ends a session as its owner's VM going does: every attachment is closed and nothing connects anymore. */
		close(id: string): void {
			const session = sessions.get(id);
			if (!session) return;
			session.open = false;
			session.state.entry = { ...session.state.entry, alive: false };
			for (const attachment of session.state.attachments) attachment.callbacks.onClose();
			session.state.attachments = [];
		},
		/** Removes a session from the list, as Gondolin does when its VM closes. */
		forget(id: string): void {
			sessions.delete(id);
		},
	};
}
