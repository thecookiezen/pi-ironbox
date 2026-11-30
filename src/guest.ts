/*
 The Guest's files: how Pi's tools and shell commands reach a prepared VM. One path rule decides which guest
 path an input names, and the file operations, the shell, and the search all resolve through it, so a tool,
 a `!` command, find, and grep observe the same guest — read-only mounts, overlays, and the /workspace alias
 included.

 The path rule, in order. An input on a read-only mount or an overlay target is already a guest path and stays
 as it is, even when it resembles a host path — and even when it is the host workspace under a parent mount,
 where the project is modified through relative paths or /workspace instead. The host workspace is aliased to
 /workspace. Any other absolute path is a guest path. A relative path is inside /workspace. The shell's
 working directory is the one exception: Pi passes the host workspace there, and a shell cannot work in a
 read-only alias, so that exact path always starts in writable /workspace.
*/

import { constants } from "node:fs";
import path from "node:path";
import {
	type BashOperations,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindToolDetails,
	type FindToolInput,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { type GondolinMounts, GUEST_WORKSPACE } from "./mounts.ts";

export type GuestIo = {
	id: string;
	fs: {
		access(filePath: string, options?: { mode?: number }): Promise<void>;
		readFile(filePath: string, options: { encoding: BufferEncoding; signal?: AbortSignal }): Promise<string>;
		readFile(filePath: string, options?: { encoding?: null; signal?: AbortSignal }): Promise<Buffer>;
		writeFile(filePath: string, data: string | Buffer, options?: { encoding?: BufferEncoding }): Promise<void>;
		mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
		stat(filePath: string, options?: { signal?: AbortSignal }): Promise<{ isDirectory(): boolean }>;
		listDir(dirPath: string, options?: { signal?: AbortSignal }): Promise<string[]>;
	};
	exec(
		command: string[],
		options?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal; stdout?: "pipe"; stderr?: "pipe" },
	): PromiseLike<{ exitCode: number | null }> & { output(): AsyncIterable<{ data: Buffer }> };
};

export type TextToolResult<TDetails> = {
	content: Array<{ type: "text"; text: string }>;
	details: TDetails | undefined;
};

export type GuestFiles = {
	read: ReadOperations;
	write: WriteOperations;
	edit: EditOperations;
	ls: LsOperations;
	find(params: FindToolInput, signal?: AbortSignal): Promise<TextToolResult<FindToolDetails>>;
	grep(params: GrepToolInput, signal?: AbortSignal): Promise<TextToolResult<GrepToolDetails>>;
};

export type Guest = {
	id: string;
	/** The guest's shell, as the probe found it: /bin/bash when the image has it, BusyBox sh otherwise. */
	shell: string;
	/** Runs shell commands in that shell for Pi's bash tool and `!` commands, through the same path rule. */
	bash: BashOperations;
	/** The plan the Guest was booted from: mounts, overlays, root disk size, and the image selection. */
	plan: GondolinMounts;
	files: GuestFiles;
};

export const DEFAULT_GREP_LIMIT = 100;
export const DEFAULT_FIND_LIMIT = 1000;

async function detectShell(io: GuestIo): Promise<string> {
	try {
		await io.fs.access("/bin/bash", { mode: constants.X_OK });
		return "/bin/bash";
	} catch {
		return "/bin/sh";
	}
}

function imageMimeType(extension: string): string | null {
	switch (extension.toLowerCase()) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".gif":
			return "image/gif";
		case ".webp":
			return "image/webp";
		default:
			return null;
	}
}

/**
 * Opens a booted VM for its files and shell: binds the path rule to the plan's mounts and overlay targets,
 * finds the shell, and assembles Pi's operations and the searches over the GuestIo seam.
 */
export async function openGuest(io: GuestIo, plan: GondolinMounts, workspacePath: string): Promise<Guest> {
	const guestRoots = [...plan.readOnlyPaths, ...plan.overlays.map((overlay) => overlay.guestPath)];
	const resolve = (inputPath: string) => toGuestPath(workspacePath, inputPath, guestRoots);
	// `!` commands pass the host working directory; the path rule above says why it goes first.
	const shellCwd = (cwd: string) => (cwd === workspacePath ? GUEST_WORKSPACE : resolve(cwd));
	const shell = await detectShell(io);

	const read: ReadOperations = {
		readFile: (filePath) => io.fs.readFile(resolve(filePath)),
		access: async (filePath) => {
			await io.fs.access(resolve(filePath));
		},
		detectImageMimeType: async (filePath) => imageMimeType(path.posix.extname(resolve(filePath))),
	};
	const write: WriteOperations = {
		writeFile: async (filePath, content) => {
			await io.fs.writeFile(resolve(filePath), content, { encoding: "utf8" });
		},
		mkdir: async (dirPath) => {
			await io.fs.mkdir(resolve(dirPath), { recursive: true });
		},
	};
	const edit: EditOperations = { readFile: read.readFile, writeFile: write.writeFile, access: read.access };
	const ls: LsOperations = {
		exists: async (filePath) => {
			try {
				await io.fs.access(resolve(filePath));
				return true;
			} catch {
				return false;
			}
		},
		stat: (filePath) => io.fs.stat(resolve(filePath)),
		readdir: (dirPath) => io.fs.listDir(resolve(dirPath)),
	};
	return {
		id: io.id,
		shell,
		bash: bashOperations(io, shell, shellCwd),
		plan,
		files: {
			read,
			write,
			edit,
			ls,
			find: (params, signal) => findFiles(io, resolve, params, signal),
			grep: (params, signal) => searchContent(io, resolve, params, signal),
		},
	};
}

function stripAtPrefix(value: string): string {
	return value.startsWith("@") ? value.slice(1) : value;
}

function toPosix(value: string): string {
	return value.split(path.sep).join(path.posix.sep);
}

function isInsideHostPath(root: string, value: string): boolean {
	const relativePath = path.relative(root, value);
	return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function hostPathToGuest(localCwd: string, hostPath: string): string {
	const relativePath = path.relative(localCwd, hostPath);
	if (!isInsideHostPath(localCwd, hostPath)) return toPosix(hostPath);
	return relativePath ? path.posix.join(GUEST_WORKSPACE, toPosix(relativePath)) : GUEST_WORKSPACE;
}

/**
 * Map a tool input to a guest path. An absolute path on a configured mount or overlay target is already a
 * guest path and must not be redirected to the writable workspace alias, even if it resembles a host path.
 */
function toGuestPath(localCwd: string, inputPath: string, guestMountPoints: readonly string[]): string {
	const trimmed = stripAtPrefix(inputPath.trim());
	if (!trimmed) return GUEST_WORKSPACE;
	if (path.isAbsolute(trimmed)) {
		if (guestMountPoints.some((root) => isInsideHostPath(root, trimmed))) {
			return path.posix.resolve("/", toPosix(trimmed));
		}
		if (isInsideHostPath(localCwd, trimmed)) return hostPathToGuest(localCwd, trimmed);
		return path.posix.resolve("/", toPosix(trimmed));
	}
	return path.posix.resolve(GUEST_WORKSPACE, toPosix(trimmed));
}

async function walkGuestFiles(
	io: GuestIo,
	root: string,
	visit: (guestPath: string, relativePath: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const stat = await io.fs.stat(root, { signal });
	if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

	const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		const entries = await io.fs.listDir(dir, { signal });
		for (const entry of entries) {
			if (entry === ".git" || entry === "node_modules") continue;
			const guestPath = path.posix.join(dir, entry);
			const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
			let entryStat: Awaited<ReturnType<GuestIo["fs"]["stat"]>>;
			try {
				entryStat = await io.fs.stat(guestPath, { signal });
			} catch {
				continue;
			}
			if (entryStat.isDirectory()) {
				if (!(await walkDirectory(guestPath, relativePath))) return false;
			} else if (!(await visit(guestPath, relativePath))) {
				return false;
			}
		}
		return true;
	};

	return walkDirectory(root, "");
}

// Like the built-in find and grep: a pattern with '/' is relative to the search root, one without
// '/' matches file names at any depth.
function matchesToolGlob(relativePath: string, pattern: string): boolean {
	const normalizedPattern = toPosix(pattern).replace(/^(?:\.\/)+/, "");
	if (normalizedPattern.includes("/")) return path.posix.matchesGlob(relativePath, normalizedPattern);
	return path.posix.matchesGlob(path.posix.basename(relativePath), normalizedPattern);
}

async function findFiles(
	io: GuestIo,
	resolveGuestPath: (inputPath: string) => string,
	params: FindToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<FindToolDetails>> {
	const root = resolveGuestPath(params.path ?? ".");
	const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_FIND_LIMIT));
	const results: string[] = [];
	// The built-in find relativizes custom-operation results; keep guest paths here so read can reuse them.
	await walkGuestFiles(
		io,
		root,
		async (guestPath, relativePath) => {
			if (matchesToolGlob(relativePath, params.pattern)) results.push(guestPath);
			return results.length <= limit;
		},
		signal,
	);
	if (results.length === 0) {
		return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
	}

	const truncation = truncateHead(results.slice(0, limit).join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	const details: FindToolDetails = {};
	const notices: string[] = [];
	if (results.length > limit) {
		details.resultLimitReached = limit;
		notices.push(`${limit} results limit reached`);
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	return {
		content: [{ type: "text", text: truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "") }],
		details: Object.keys(details).length ? details : undefined,
	};
}
function createLineMatcher(pattern: string, literal: boolean | undefined, ignoreCase: boolean | undefined) {
	if (literal) {
		const needle = ignoreCase ? pattern.toLowerCase() : pattern;
		return (line: string) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
	}
	const regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
	return (line: string) => regex.test(line);
}

function appendGrepBlock(params: {
	outputLines: string[];
	lines: string[];
	relativePath: string;
	lineIndex: number;
	contextLines: number;
}): boolean {
	let linesTruncated = false;
	const start = params.contextLines > 0 ? Math.max(0, params.lineIndex - params.contextLines) : params.lineIndex;
	const end =
		params.contextLines > 0
			? Math.min(params.lines.length - 1, params.lineIndex + params.contextLines)
			: params.lineIndex;

	for (let index = start; index <= end; index++) {
		const rawLine = params.lines[index] ?? "";
		const { text, wasTruncated } = truncateLine(rawLine.replace(/\r/g, ""));
		if (wasTruncated) linesTruncated = true;
		const separator = index === params.lineIndex ? ":" : "-";
		params.outputLines.push(`${params.relativePath}${separator}${index + 1}${separator} ${text}`);
	}
	return linesTruncated;
}

async function searchContent(
	io: GuestIo,
	resolveGuestPath: (inputPath: string) => string,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const root = resolveGuestPath(params.path ?? ".");
	const rootStat = await io.fs.stat(root, { signal });
	const rootIsDirectory = rootStat.isDirectory();
	const matcher = createLineMatcher(params.pattern, params.literal, params.ignoreCase);
	const contextLines = params.context && params.context > 0 ? params.context : 0;
	const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const outputLines: string[] = [];
	const details: GrepToolDetails = {};
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;

	await walkGuestFiles(
		io,
		root,
		async (guestPath, relativePath) => {
			if (matchCount >= effectiveLimit) return false;
			if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
			let content: string;
			try {
				content = await io.fs.readFile(guestPath, { encoding: "utf8", signal });
			} catch {
				return true;
			}
			const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
			const displayPath = rootIsDirectory ? relativePath : path.posix.basename(guestPath);
			for (let index = 0; index < lines.length; index++) {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (!matcher(lines[index] ?? "")) continue;
				matchCount++;
				if (appendGrepBlock({ outputLines, lines, relativePath: displayPath, lineIndex: index, contextLines })) {
					linesTruncated = true;
				}
				if (matchCount >= effectiveLimit) {
					matchLimitReached = true;
					return false;
				}
			}
			return true;
		},
		signal,
	);

	if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

	const rawOutput = outputLines.join("\n");
	const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
	const notices: string[] = [];
	let output = truncation.content;

	if (matchLimitReached) {
		details.matchLimitReached = effectiveLimit;
		notices.push(`${effectiveLimit} matches limit reached`);
	}
	if (linesTruncated) {
		details.linesTruncated = true;
		notices.push("long lines truncated");
	}
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

	return {
		content: [{ type: "text", text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
	if (!env) return undefined;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") result[key] = value;
	}
	return result;
}

function bashOperations(io: GuestIo, shell: string, shellCwd: (cwd: string) => string): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const guestCwd = shellCwd(cwd);
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			let timedOut = false;
			const timer =
				timeout && timeout > 0
					? setTimeout(() => {
							timedOut = true;
							controller.abort();
						}, timeout * 1000)
					: undefined;

			try {
				const proc = io.exec([shell, "-lc", command], {
					cwd: guestCwd,
					// Host temporary directories are not guest paths, even when the workspace is mounted.
					env: { ...sanitizeEnv(env), TMPDIR: "/tmp" },
					signal: controller.signal,
					stdout: "pipe",
					stderr: "pipe",
				});
				for await (const chunk of proc.output()) onData(chunk.data);
				const result = await proc;
				return { exitCode: result.exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}
