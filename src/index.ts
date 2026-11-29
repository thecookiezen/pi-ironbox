/**
 * Route Pi's tools and shell commands through a Gondolin micro-VM.
 * The host working directory is writable at /workspace; additional mounts
 * from the global gondolin.json configuration are read-only, and overlays
 * expose host directories through writable views whose changes stay in the VM.
 */

import { constants } from "node:fs";
import path from "node:path";
import { VM } from "@earendil-works/gondolin";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	type EditOperations,
	type FindToolDetails,
	type FindToolInput,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	getAgentDir,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";

import { GUEST_WORKSPACE, loadGondolinMounts, type OverlayPlan } from "./mounts.ts";
import { initializeOverlays } from "./overlays.ts";

const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 1000;

type TextToolResult<TDetails> = {
	content: Array<{ type: "text"; text: string }>;
	details: TDetails | undefined;
};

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

function createGondolinReadOps(vm: VM, resolveGuestPath: (inputPath: string) => string): ReadOperations {
	return {
		readFile: async (filePath) => vm.fs.readFile(resolveGuestPath(filePath)),
		access: async (filePath) => {
			await vm.fs.access(resolveGuestPath(filePath));
		},
		detectImageMimeType: async (filePath) => {
			const ext = path.posix.extname(resolveGuestPath(filePath)).toLowerCase();
			if (ext === ".png") return "image/png";
			if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
			if (ext === ".gif") return "image/gif";
			if (ext === ".webp") return "image/webp";
			return null;
		},
	};
}

function createGondolinWriteOps(vm: VM, resolveGuestPath: (inputPath: string) => string): WriteOperations {
	return {
		writeFile: async (filePath, content) => {
			await vm.fs.writeFile(resolveGuestPath(filePath), content, { encoding: "utf8" });
		},
		mkdir: async (dirPath) => {
			await vm.fs.mkdir(resolveGuestPath(dirPath), { recursive: true });
		},
	};
}

function createGondolinEditOps(vm: VM, resolveGuestPath: (inputPath: string) => string): EditOperations {
	const readOps = createGondolinReadOps(vm, resolveGuestPath);
	const writeOps = createGondolinWriteOps(vm, resolveGuestPath);
	return {
		readFile: readOps.readFile,
		writeFile: writeOps.writeFile,
		access: readOps.access,
	};
}

function createGondolinLsOps(vm: VM, resolveGuestPath: (inputPath: string) => string): LsOperations {
	return {
		exists: async (filePath) => {
			try {
				await vm.fs.access(resolveGuestPath(filePath));
				return true;
			} catch {
				return false;
			}
		},
		stat: async (filePath) => vm.fs.stat(resolveGuestPath(filePath)),
		readdir: async (dirPath) => vm.fs.listDir(resolveGuestPath(dirPath)),
	};
}

async function walkGuestFiles(
	vm: VM,
	root: string,
	visit: (guestPath: string, relativePath: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const stat = await vm.fs.stat(root, { signal });
	if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

	const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
		if (signal?.aborted) throw new Error("Operation aborted");
		const entries = await vm.fs.listDir(dir, { signal });
		for (const entry of entries) {
			if (entry === ".git" || entry === "node_modules") continue;
			const guestPath = path.posix.join(dir, entry);
			const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
			let entryStat: Awaited<ReturnType<VM["fs"]["stat"]>>;
			try {
				entryStat = await vm.fs.stat(guestPath, { signal });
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

async function executeGondolinFind(
	vm: VM,
	resolveGuestPath: (inputPath: string) => string,
	params: FindToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<FindToolDetails>> {
	const root = resolveGuestPath(params.path ?? ".");
	const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_FIND_LIMIT));
	const results: string[] = [];
	// The built-in find relativizes custom-operation results; keep guest paths here so read can reuse them.
	await walkGuestFiles(
		vm,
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

async function executeGondolinGrep(
	vm: VM,
	resolveGuestPath: (inputPath: string) => string,
	params: GrepToolInput,
	signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
	const root = resolveGuestPath(params.path ?? ".");
	const rootStat = await vm.fs.stat(root, { signal });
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
		vm,
		root,
		async (guestPath, relativePath) => {
			if (matchCount >= effectiveLimit) return false;
			if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
			let content: string;
			try {
				content = await vm.fs.readFile(guestPath, { encoding: "utf8", signal });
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

function createGondolinBashOps(
	vm: VM,
	resolveGuestPath: (inputPath: string) => string,
	shellPath: string,
): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const guestCwd = resolveGuestPath(cwd);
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
				const proc = vm.exec([shellPath, "-lc", command], {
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

/** One line per overlay for /gondolin: the target, its host sources, and what writes do. */
function describeOverlay(overlay: OverlayPlan): string {
	const sources = overlay.lowerLayers.map((layer) => layer.hostPath).join(", ");
	return `Overlay ${overlay.name}: ${overlay.guestPath} ← read-only host ${sources}; writes are guest-only and discarded on shutdown or /reload`;
}

export default function (pi: ExtensionAPI) {
	const localCwd = process.cwd();
	const localRead = createReadTool(localCwd);
	const localWrite = createWriteTool(localCwd);
	const localEdit = createEditTool(localCwd);
	const localBash = createBashTool(localCwd);
	const localGrep = createGrepTool(localCwd);
	const localFind = createFindTool(localCwd);
	const localLs = createLsTool(localCwd);

	let vm: VM | undefined;
	let vmStarting: Promise<VM> | undefined;
	let shellPath = "/bin/sh";
	let readOnlyPaths: string[] = [];
	let overlays: OverlayPlan[] = [];
	let rootfsSize: string | undefined;
	const resolveGuestPath = (inputPath: string) =>
		toGuestPath(localCwd, inputPath, [...readOnlyPaths, ...overlays.map((overlay) => overlay.guestPath)]);
	const configPath = path.join(getAgentDir(), "gondolin.json");

	async function startVm(ctx?: ExtensionContext): Promise<VM> {
		ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("accent", `Gondolin: starting ${GUEST_WORKSPACE}`));
		try {
			const configured = await loadGondolinMounts(localCwd, configPath);
			const created = await VM.create({
				sessionLabel: `pi ${path.basename(localCwd)}`,
				rootfs: { mode: "cow", size: configured.rootfsSize },
				// Build tools need scratch space beyond the default memory-backed /tmp capacity.
				tmpfs: {},
				env: { TMPDIR: "/tmp" },
				vfs: { mounts: configured.mounts },
			});
			try {
				// exec waits for the VFS bind mounts, so the internal lower layers exist before the overlays
				// are assembled. A VM whose mounts differ from the configuration is never published.
				await initializeOverlays(created, configured.overlays);
				// The Alpine image installs bash at /bin/bash (also Gondolin's default shell); BusyBox sh is the fallback.
				try {
					await created.fs.access("/bin/bash", { mode: constants.X_OK });
					shellPath = "/bin/bash";
				} catch {
					shellPath = "/bin/sh";
				}
			} catch (error) {
				await created.close().catch((closeError) => {
					ctx?.ui.notify(`Gondolin: could not close the VM after a startup failure: ${String(closeError)}`, "error");
				});
				throw error;
			}
			readOnlyPaths = configured.readOnlyPaths;
			overlays = configured.overlays;
			rootfsSize = configured.rootfsSize;
			vm = created;
			ctx?.ui.setStatus(
				"gondolin",
				ctx.ui.theme.fg("accent", `Gondolin: ${created.id.slice(0, 8)} (${GUEST_WORKSPACE})`),
			);
			ctx?.ui.notify(`Gondolin VM ready. ${localCwd} is mounted at ${GUEST_WORKSPACE}.`, "info");
			return created;
		} catch (error) {
			ctx?.ui.setStatus("gondolin", ctx.ui.theme.fg("error", "Gondolin: startup failed"));
			throw error;
		}
	}

	async function ensureVm(ctx?: ExtensionContext): Promise<VM> {
		if (vm) return vm;
		if (!vmStarting) {
			vmStarting = startVm(ctx).finally(() => {
				vmStarting = undefined;
			});
		}
		return vmStarting;
	}

	pi.on("session_start", async (_event, ctx) => {
		await ensureVm(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const activeVm = vm;
		vm = undefined;
		vmStarting = undefined;
		if (!activeVm) return;
		ctx.ui.setStatus("gondolin", ctx.ui.theme.fg("muted", "Gondolin: stopping"));
		try {
			await activeVm.close();
		} finally {
			ctx.ui.setStatus("gondolin", undefined);
		}
	});

	pi.registerCommand("gondolin", {
		description: "Show Gondolin VM status",
		handler: async (_args, ctx) => {
			const activeVm = await ensureVm(ctx);
			ctx.ui.notify(
				[
					`Gondolin VM: ${activeVm.id}`,
					`Host workspace: ${localCwd}`,
					`Guest workspace: ${GUEST_WORKSPACE} (read-write)`,
					`Configuration: ${configPath}`,
					`Root disk: ${rootfsSize} (temporary copy-on-write)`,
					`Temporary files: /tmp (disk-backed)`,
					...readOnlyPaths.map((directory) => `Read-only mount: ${directory}`),
					...overlays.map(describeOverlay),
					...(overlays.length
						? ["Overlay sources are readable by the agent; read-only prevents host changes, not disclosure"]
						: []),
					`Shell: ${shellPath}`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerTool({
		...localRead,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createReadTool(GUEST_WORKSPACE, {
				operations: createGondolinReadOps(activeVm, resolveGuestPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localWrite,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createWriteTool(GUEST_WORKSPACE, {
				operations: createGondolinWriteOps(activeVm, resolveGuestPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localEdit,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createEditTool(GUEST_WORKSPACE, {
				operations: createGondolinEditOps(activeVm, resolveGuestPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localBash,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createBashTool(GUEST_WORKSPACE, {
				operations: createGondolinBashOps(activeVm, resolveGuestPath, shellPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localLs,
		async execute(id, params, signal, onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			const tool = createLsTool(GUEST_WORKSPACE, {
				operations: createGondolinLsOps(activeVm, resolveGuestPath),
			});
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	pi.registerTool({
		...localFind,
		description: `Search the Gondolin VM for files by glob pattern. Returns absolute guest paths that can be passed directly to read. Searches /workspace by default; specify path to search an additional mount. Skips .git and node_modules. Output is truncated to ${DEFAULT_FIND_LIMIT} results or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first).`,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			return executeGondolinFind(activeVm, resolveGuestPath, params, signal);
		},
	});

	pi.registerTool({
		...localGrep,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const activeVm = await ensureVm(ctx);
			return executeGondolinGrep(activeVm, resolveGuestPath, params, signal);
		},
	});

	pi.on("user_bash", async (_event, ctx) => {
		const activeVm = await ensureVm(ctx);
		return {
			operations: createGondolinBashOps(
				activeVm,
				(cwd) => (cwd === localCwd ? GUEST_WORKSPACE : resolveGuestPath(cwd)),
				shellPath,
			),
		};
	});

	pi.on("before_agent_start", async (event, ctx) => {
		await ensureVm(ctx);
		const localLine = `Current working directory: ${localCwd}`;
		const guestLine = `Current working directory: ${GUEST_WORKSPACE} (Gondolin VM; host workspace mounted from ${localCwd})`;
		const systemPrompt = event.systemPrompt.includes(localLine)
			? event.systemPrompt.replace(localLine, guestLine)
			: `${event.systemPrompt}\n\n${guestLine}`;
		const mountsPrompt = readOnlyPaths.length
			? `\n\nAdditional host directories mounted read-only in the Gondolin VM (same absolute paths; use absolute paths in tools and shell commands). Paths on these mounts stay read-only even if they contain the project; use /workspace paths or relative paths to modify the project:\n${readOnlyPaths.map((directory) => `- ${directory}`).join("\n")}`
			: "";
		const overlaysPrompt = overlays.length
			? `\n\nOverlay mounts in the Gondolin VM expose read-only host directories as writable merged views (use absolute paths in tools and shell commands). New files, modifications, deletions, and renames there affect only the temporary guest layer and are discarded when the VM stops; host files are never changed:\n${overlays
					.map((overlay) => `- ${overlay.guestPath} ← ${overlay.lowerLayers.map((layer) => layer.hostPath).join(", ")}`)
					.join("\n")}`
			: "";
		return { systemPrompt: systemPrompt + mountsPrompt + overlaysPrompt };
	});
}
