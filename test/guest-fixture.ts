// An in-memory recording guest: the test adapter for the GuestIo seam, shared by the suites that drive the file
// operations directly (guest.test.ts), the tools wired to them (tools.test.ts), and the Session that boots them
// (session.test.ts). Every interaction lands in `timeline` in call order, as `fs:<operation> <path>`,
// `exec:<argv>`, or `close`; a suite that records other things passes its own array.

import path from "node:path";
import { vi } from "vitest";
import type { GuestIo } from "../src/guest.ts";
import { apkInstalledDb } from "./image-fixture.ts";

/** How a command ends when a test decides it: a result, a hang until aborted, or a rejection. */
export type ExecOverride = { exitCode: number; stdout?: string; stderr?: string } | { hang: true } | Error;

export type RecordingGuestOptions = {
	/** Guest files by absolute path, seeded over the boot's special files; parent directories exist implicitly. */
	files?: Record<string, string>;
	/** Directories that exist without holding files, beyond the parents of `files`. */
	directories?: string[];
	/** Whether /bin/bash is installed; it is by default. */
	bash?: boolean;
	/** What /proc/filesystems reports; OverlayFS is available by default. */
	procFilesystems?: string;
	/** What /lib/apk/db/installed lists, as apkInstalledDb writes it. */
	installedDb?: string;
	/** Files that exist but cannot be read, as a search must skip. */
	unreadable?: string[];
	/** Directories that list as empty until a `/bin/mount` names them as its target, as an overlay target before
	 * its merged view is mounted. */
	emptyUntilMounted?: string[];
	/** Decides how selected commands end; commands it does not mention exit 0. */
	exec?: (command: string[]) => ExecOverride | undefined;
};

/** A shell command the guest was asked to run, with the working directory and environment it was given. */
export type GuestExecCall = { command: string[]; cwd: string | undefined; env: Record<string, string> | undefined };

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
const enoent = (target: string) => failure("ENOENT", `ENOENT: no such file or directory, '${target}'`);

export function recordingGuest(options: RecordingGuestOptions = {}, timeline: string[] = []) {
	const execs: GuestExecCall[] = [];
	const files = new Map<string, string>(
		Object.entries({
			"/bin/bash": "#!/bin/bash\n",
			"/proc/filesystems": "nodev\toverlay\n",
			"/lib/apk/db/installed": apkInstalledDb("bash"),
			...options.files,
		}),
	);
	if (options.bash === false) files.delete("/bin/bash");
	if (options.procFilesystems) files.set("/proc/filesystems", options.procFilesystems);
	if (options.installedDb) files.set("/lib/apk/db/installed", options.installedDb);
	const directories = new Set<string>(["/", ...(options.directories ?? [])]);
	const addParents = (entry: string) => {
		for (let dir = path.posix.dirname(entry); dir !== "/"; dir = path.posix.dirname(dir)) directories.add(dir);
	};
	for (const file of files.keys()) addParents(file);
	const exists = (target: string) => files.has(target) || directories.has(target);
	const unreadable = new Set(options.unreadable ?? []);
	const merged = new Set(options.emptyUntilMounted ?? []);
	const mounted = new Set<string>();

	async function readFile(filePath: string, opts: { encoding: BufferEncoding; signal?: AbortSignal }): Promise<string>;
	async function readFile(filePath: string, opts?: { encoding?: null; signal?: AbortSignal }): Promise<Buffer>;
	async function readFile(
		filePath: string,
		opts?: { encoding?: BufferEncoding | null; signal?: AbortSignal },
	): Promise<string | Buffer> {
		timeline.push(`fs:readFile ${filePath}`);
		const content = files.get(filePath);
		if (content === undefined) throw enoent(filePath);
		if (unreadable.has(filePath)) throw failure("EACCES", `EACCES: permission denied, '${filePath}'`);
		return opts?.encoding ? content : Buffer.from(content);
	}

	const io: GuestIo = {
		id: "test-vm",
		fs: {
			async access(filePath) {
				timeline.push(`fs:access ${filePath}`);
				if (!exists(filePath)) throw enoent(filePath);
			},
			readFile,
			async writeFile(filePath, data, opts) {
				timeline.push(`fs:writeFile ${filePath}`);
				files.set(filePath, typeof data === "string" ? data : Buffer.from(data).toString(opts?.encoding ?? "utf8"));
				addParents(filePath);
			},
			async mkdir(dirPath, opts) {
				timeline.push(`fs:mkdir ${dirPath}`);
				directories.add(dirPath);
				if (opts?.recursive) addParents(dirPath);
			},
			async stat(filePath) {
				timeline.push(`fs:stat ${filePath}`);
				if (files.has(filePath)) return { isDirectory: () => false };
				if (directories.has(filePath)) return { isDirectory: () => true };
				throw enoent(filePath);
			},
			async listDir(dirPath) {
				timeline.push(`fs:listDir ${dirPath}`);
				if (files.has(dirPath)) throw new Error(`Not a directory: ${dirPath}`);
				if (!directories.has(dirPath)) throw enoent(dirPath);
				if (merged.has(dirPath) && !mounted.has(dirPath)) return [];
				const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
				const children = [...files.keys(), ...directories]
					.filter((entry) => entry !== dirPath && entry.startsWith(prefix))
					.map((entry) => entry.slice(prefix.length).split("/")[0]);
				return [...new Set(children)].sort();
			},
		},
		exec(command, execOptions) {
			timeline.push(`exec:${command.join(" ")}`);
			execs.push({ command, cwd: execOptions?.cwd, env: execOptions?.env });
			const target = command.at(-1);
			if (command[0] === "/bin/mount" && target) mounted.add(target);
			const override = options.exec?.(command) ?? { exitCode: 0 };
			return fakeProcess(override, execOptions?.signal);
		},
	};

	const close = vi.fn(async () => {
		timeline.push("close");
	});

	return { io, close, timeline, execs, disk: files };
}

/** What a finished command reports, as Gondolin's ExecResult and overlays' OverlayExecResult both read it. */
type ExecResult = { exitCode: number; stdout: string; stderr: string };

/** A Gondolin-like process: awaited for its result, iterated for output, and rejecting when aborted. */
function fakeProcess(override: ExecOverride, signal: AbortSignal | undefined): ReturnType<GuestIo["exec"]> {
	const outcome = new Promise<ExecResult>((resolve, reject) => {
		const onAbort = () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		if (override instanceof Error) reject(override);
		else if (!("hang" in override))
			resolve({ exitCode: override.exitCode, stdout: override.stdout ?? "", stderr: override.stderr ?? "" });
	});
	const exited = outcome.then((value) => value);
	// The output loop may observe the failure first and skip awaiting the process; that must not look unhandled.
	exited.catch(() => {});
	const chunks =
		override instanceof Error || "hang" in override
			? []
			: [override.stdout ?? "", override.stderr ?? ""].filter(Boolean);
	return Object.assign(exited, {
		output: () => {
			const iterate = async function* () {
				for (const chunk of chunks) yield { data: Buffer.from(chunk) };
				await outcome;
			};
			return iterate();
		},
	});
}
