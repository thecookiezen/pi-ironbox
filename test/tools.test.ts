// Exercise Gondolin's registered tools against real mount providers and a simulated guest disk, without booting a VM.

import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { VM } from "@earendil-works/gondolin";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionHandler,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
	UserBashEvent,
	UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import gondolinExtension from "../src/index.ts";

const OVERLAY_TARGET = "/root/.m2/repository";
const OVERLAY_UPPER = "/var/lib/pi-ironbox/overlays/maven-cache/upper";
const OVERLAY_WORK = "/var/lib/pi-ironbox/overlays/maven-cache/work";
const LOWER_MOUNT = "/run/pi-ironbox/lower/maven-cache/0";
const MOUNT_COMMAND = `exec:/bin/mount -t overlay overlay -o lowerdir=${LOWER_MOUNT},upperdir=${OVERLAY_UPPER},workdir=${OVERLAY_WORK} -- ${OVERLAY_TARGET}`;
const OVERLAYFS_PROBE = "exec:/sbin/modprobe overlay";
const PROC_FILESYSTEMS_READ = "fs:readFile /proc/filesystems";

describe("Gondolin tool routing and lifecycle", () => {
	let root: string;
	let workspace: string;
	let reference: string;
	let repository: string;
	let tools: Map<string, ToolDefinition>;
	let command: Omit<RegisteredCommand, "sourceInfo">;
	let beforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
	let userBash: ExtensionHandler<UserBashEvent, UserBashEventResult>;
	let sessionShutdown: (event: unknown, ctx: ExtensionContext) => Promise<void>;
	let shellCwds: (string | undefined)[];
	let shellEnvs: (Record<string, string> | undefined)[];
	/** Every guest interaction in order: `exec:<argv>`, `fs:<operation> <path>`, `vfs:<path>`, or `close`. */
	let timeline: string[];
	let execResults:
		| ((command: string[]) => { exitCode: number; stdout?: string; stderr?: string } | undefined)
		| undefined;
	/** Paths below these roots behave like the guest's own disk, exactly as overlay targets do. */
	let guestRoots: string[];
	let guestFiles: Map<string, string>;
	/** What the guest reports from /proc/filesystems until a test says otherwise. */
	let procFilesystems: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-tools-"));
		workspace = path.join(root, "project");
		reference = path.join(root, "reference docs");
		await mkdir(path.join(workspace, "src"), { recursive: true });
		await mkdir(path.join(reference, "nested"), { recursive: true });
		await writeFile(path.join(workspace, "src", "app.ts"), "project source");
		await writeFile(path.join(reference, "nested", "notes.txt"), "reference content");
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [reference] }));
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		vi.spyOn(process, "cwd").mockReturnValue(workspace);
		shellCwds = [];
		shellEnvs = [];
		timeline = [];
		execResults = undefined;
		guestRoots = [];
		guestFiles = new Map();
		procFilesystems = "nodev\toverlay\n";
		vi.spyOn(VM, "create").mockImplementation(async (options) => {
			const mounts = options?.vfs?.mounts ?? {};
			let mounted = false;
			const isGuestPath = (filePath: string) =>
				guestRoots.some((guestRoot) => filePath === guestRoot || filePath.startsWith(`${guestRoot}/`));
			const isGuestDirectory = (filePath: string) =>
				filePath === "/" ||
				guestRoots.includes(filePath) ||
				[...guestRoots, ...guestFiles.keys()].some((known) => known.startsWith(`${filePath}/`));
			const guestStat = (filePath: string) => {
				const content = guestFiles.get(filePath);
				if (content !== undefined) {
					return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: content.length };
				}
				if (isGuestDirectory(filePath)) {
					return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 };
				}
				throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${filePath}'`), { code: "ENOENT" });
			};
			// Like Gondolin, VFS mounts are served by host providers; overlay targets are left to the guest disk.
			async function resolve(filePath: string, operation: string) {
				timeline.push(`fs:${operation} ${filePath}`);
				const mount = Object.keys(mounts).find((prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`));
				if (mount) {
					timeline.push(`vfs:${filePath}`);
					return { provider: mounts[mount], relative: filePath.slice(mount.length) || "/" };
				}
				if (!isGuestPath(filePath)) throw new Error(`Unmounted guest path: ${filePath}`);
				return undefined;
			}
			// Only the VM surface used by the tools and the startup commands is needed by this fixture.
			return {
				id: "test-vm",
				exec: (command: string[], options?: { cwd?: string; env?: Record<string, string> }) => {
					timeline.push(`exec:${command.join(" ")}`);
					shellCwds.push(options?.cwd);
					shellEnvs.push(options?.env);
					const failure = execResults?.(command);
					if (command[0] === "/bin/mount") mounted = true;
					return Object.assign(
						Promise.resolve({
							exitCode: failure?.exitCode ?? 0,
							stdout: failure?.stdout ?? "",
							stderr: failure?.stderr ?? "",
						}),
						{ output: async function* () {} },
					);
				},
				close: async () => {
					timeline.push("close");
				},
				fs: {
					async access(filePath: string) {
						const target = await resolve(filePath, "access");
						if (target) {
							await target.provider.stat(target.relative);
							return;
						}
						// The guest's own shell lives outside the simulated roots; only the startup probe depends on it.
						if (filePath === "/bin/bash") return;
						guestStat(filePath);
					},
					async stat(filePath: string) {
						const target = await resolve(filePath, "stat");
						return target ? target.provider.stat(target.relative) : guestStat(filePath);
					},
					async listDir(filePath: string) {
						const target = await resolve(filePath, "listDir");
						if (target) return target.provider.readdir(target.relative);
						if (!isGuestDirectory(filePath)) throw new Error(`Not a directory: ${filePath}`);
						// Until the mount runs, an overlay target is an empty guest directory; the merged view follows.
						if (!mounted) return [];
						const prefix = `${filePath}/`;
						return [
							...new Set(
								[...guestRoots, ...guestFiles.keys()]
									.filter((known) => known.startsWith(prefix))
									.map((known) => known.slice(prefix.length).split("/")[0]),
							),
						].sort();
					},
					async readFile(filePath: string, options?: { encoding?: BufferEncoding }) {
						if (filePath === "/proc/filesystems") {
							timeline.push(`fs:readFile ${filePath}`);
							return procFilesystems;
						}
						const target = await resolve(filePath, "readFile");
						if (target) {
							const handle = await target.provider.open(target.relative, "r");
							try {
								return await handle.readFile(options);
							} finally {
								await handle.close();
							}
						}
						const content = guestFiles.get(filePath);
						if (content === undefined) throw Object.assign(new Error(`ENOENT: '${filePath}'`), { code: "ENOENT" });
						return options?.encoding ? content : Buffer.from(content);
					},
					async mkdir(filePath: string, options?: { recursive?: boolean }) {
						const target = await resolve(filePath, "mkdir");
						if (target) return target.provider.mkdir(target.relative, options);
					},
					async writeFile(filePath: string, content: string) {
						const target = await resolve(filePath, "writeFile");
						if (target) {
							const handle = await target.provider.open(target.relative, "w");
							try {
								await handle.write(Buffer.from(content), 0, Buffer.byteLength(content), 0);
							} finally {
								await handle.close();
							}
							return;
						}
						guestFiles.set(filePath, content);
					},
				},
			} as unknown as VM;
		});
		tools = new Map();
		gondolinExtension({
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerCommand: (name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
				command = { name, ...options };
			},
			on: (event: string, handler: unknown) => {
				// The registration name decides the handler's event and result types.
				if (event === "user_bash") userBash = handler as ExtensionHandler<UserBashEvent, UserBashEventResult>;
				if (event === "before_agent_start") {
					beforeAgentStart = handler as ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
				}
				if (event === "session_shutdown") {
					sessionShutdown = handler as (event: unknown, ctx: ExtensionContext) => Promise<void>;
				}
				return () => {};
			},
		} as unknown as ExtensionAPI);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	async function execute(name: string, params: Record<string, unknown>, signal?: AbortSignal) {
		// The extension's startup UI is optional; this fixture exercises the registered tool backend only.
		return tools
			.get(name)!
			.execute("test-call", params, signal, undefined, undefined as unknown as ExtensionToolContext);
	}

	const context = () =>
		({
			ui: { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, text: string) => text } },
		}) as unknown as ExtensionContext;

	/** Configures one overlay over a host repository and seeds the simulated guest disk with its merged view. */
	async function configureOverlay(guestPath = OVERLAY_TARGET) {
		repository = path.join(root, ".m2", "repository");
		await mkdir(path.join(repository, "org", "example"), { recursive: true });
		await writeFile(path.join(repository, "org", "example", "lib.jar"), "artifact");
		await writeFile(
			path.join(root, "gondolin.json"),
			JSON.stringify({ overlays: [{ name: "maven-cache", lowerPaths: [repository], guestPath }] }),
		);
		// The ephemeral upper layer lives on the guest disk as well, below Ironbox's internal state root.
		guestRoots = ["/var/lib/pi-ironbox/overlays", guestPath];
		guestFiles.set(path.posix.join(guestPath, "org", "example", "lib.jar"), "artifact");
	}

	it.each([undefined, "src", "/workspace/src"])(
		"find results can be read directly from the workspace: %s",
		async (searchPath) => {
			const result = await execute("find", { pattern: "*.ts", path: searchPath });
			expect(result.content).toEqual([{ type: "text", text: "/workspace/src/app.ts" }]);
			const block = result.content[0];
			if (block.type !== "text") throw new Error("Expected text find output");
			const read = await execute("read", { path: block.text });
			expect(read.content).toEqual([{ type: "text", text: "project source" }]);
		},
	);

	it("finds an additional mount and passes its output directly to read", async () => {
		const result = await execute("find", { pattern: "*.txt", path: reference });
		const block = result.content[0];
		if (block.type !== "text") throw new Error("Expected text find output");
		expect(block.text).toBe(`${reference}/nested/notes.txt`);
		const read = await execute("read", { path: block.text });
		expect(read.content).toEqual([{ type: "text", text: "reference content" }]);
	});

	it("keeps parent-mount paths read-only while relative paths and /workspace remain writable", async () => {
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [root] }));
		const absolutePath = `${workspace}/src/app.ts`;
		const found = await execute("find", { pattern: "*.ts", path: workspace });
		expect(found.content).toEqual([{ type: "text", text: absolutePath }]);
		const read = await execute("read", { path: absolutePath });
		expect(read.content).toEqual([{ type: "text", text: "project source" }]);
		const grep = await execute("grep", { pattern: "project source", path: workspace });
		expect(grep.content).toEqual([{ type: "text", text: "src/app.ts:1: project source" }]);
		await expect(execute("write", { path: absolutePath, content: "blocked" })).rejects.toMatchObject({ errno: 30 });
		await expect(
			execute("edit", { path: absolutePath, oldText: "project source", newText: "blocked" }),
		).rejects.toThrow();
		for (const filePath of ["src/app.ts", "/workspace/src/app.ts"]) {
			await execute("write", { path: filePath, content: "workspace update" });
			const updated = await execute("read", { path: absolutePath });
			expect(updated.content).toEqual([{ type: "text", text: "workspace update" }]);
		}
		const defaultFind = await execute("find", { pattern: "*.ts" });
		expect(defaultFind.content).toEqual([{ type: "text", text: "/workspace/src/app.ts" }]);
	});

	it("starts user shell commands in writable /workspace when a parent is mounted", async () => {
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [root] }));
		const result = await userBash(
			{ type: "user_bash", command: "pwd", excludeFromContext: false, cwd: workspace },
			undefined as unknown as ExtensionContext,
		);
		if (!result?.operations) throw new Error("Expected Gondolin bash operations");
		await result.operations.exec("pwd", workspace, { onData: () => {} });
		expect(shellCwds.at(-1)).toBe("/workspace");
	});

	it("uses an 8G copy-on-write root disk with disk-backed scratch space by default", async () => {
		await execute("find", { pattern: "*.ts" });
		expect(VM.create).toHaveBeenCalledWith(
			expect.objectContaining({
				rootfs: { mode: "cow", size: "8G" },
				tmpfs: {},
				env: { TMPDIR: "/tmp" },
			}),
		);
	});

	it("passes the configured root disk size to VM creation", async () => {
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ rootfsSize: "16G" }));
		await execute("find", { pattern: "*.ts" });
		expect(VM.create).toHaveBeenCalledWith(expect.objectContaining({ rootfs: { mode: "cow", size: "16G" } }));
	});

	it("replaces the host TMPDIR for agent shell commands while preserving other variables", async () => {
		vi.stubEnv("TMPDIR", "/host-only/temporary");
		vi.stubEnv("GONDOLIN_TEST_ENV", "preserved");
		await execute("bash", { command: "true" });
		expect(shellEnvs.at(-1)).toMatchObject({ TMPDIR: "/tmp", GONDOLIN_TEST_ENV: "preserved" });
	});

	it("replaces host TMPDIR for user shell commands, including when no environment is supplied", async () => {
		const result = await userBash(
			{ type: "user_bash", command: "true", excludeFromContext: false, cwd: workspace },
			undefined as unknown as ExtensionContext,
		);
		if (!result?.operations) throw new Error("Expected Gondolin bash operations");
		await result.operations.exec("true", workspace, {
			onData: () => {},
			env: { TMPDIR: "/host-only/temporary", GONDOLIN_TEST_ENV: "preserved" },
		});
		expect(shellEnvs.at(-1)).toEqual({ TMPDIR: "/tmp", GONDOLIN_TEST_ENV: "preserved" });
		await result.operations.exec("true", workspace, { onData: () => {} });
		expect(shellEnvs.at(-1)).toEqual({ TMPDIR: "/tmp" });
	});

	it("keeps the default search scoped to the workspace", async () => {
		const result = await execute("find", { pattern: "*.txt" });
		expect(result.content).toEqual([{ type: "text", text: "No files found matching pattern" }]);
	});

	it("accepts a host workspace path but returns a guest workspace path", async () => {
		const result = await execute("find", { pattern: "*.ts", path: workspace });
		expect(result.content).toEqual([{ type: "text", text: "/workspace/src/app.ts" }]);
	});

	it("preserves relative glob matching and skips .git and node_modules", async () => {
		for (const directory of [".git", "node_modules", "other"]) {
			await mkdir(path.join(workspace, directory));
			await writeFile(path.join(workspace, directory, "other.ts"), "ignored or unmatched");
		}
		const result = await execute("find", { pattern: "./src/*.ts" });
		expect(result.content).toEqual([{ type: "text", text: "/workspace/src/app.ts" }]);
		const all = await execute("find", { pattern: "*.ts" });
		expect(all.content).toEqual([{ type: "text", text: "/workspace/other/other.ts\n/workspace/src/app.ts" }]);
	});

	it("reports a result limit only when more matches exist", async () => {
		const exact = await execute("find", { pattern: "*.ts", limit: 1 });
		expect(exact.details).toBeUndefined();
		await writeFile(path.join(workspace, "src", "second.ts"), "second");
		const limited = await execute("find", { pattern: "*.ts", limit: 1 });
		expect(limited.content).toEqual([{ type: "text", text: "/workspace/src/app.ts\n\n[1 results limit reached]" }]);
		expect(limited.details).toMatchObject({ resultLimitReached: 1 });
	});

	it("clamps limits below one", async () => {
		await writeFile(path.join(workspace, "src", "second.ts"), "second");
		const result = await execute("find", { pattern: "*.ts", limit: 0 });
		expect(result.details).toMatchObject({ resultLimitReached: 1 });
	});

	it("retains the byte limit for absolute-path output", async () => {
		await Promise.all(
			Array.from({ length: 240 }, (_, index) =>
				writeFile(path.join(reference, `${String(index).padStart(3, "0")}-${"x".repeat(235)}.txt`), "data"),
			),
		);
		const result = await execute("find", { pattern: "*.txt", path: reference });
		expect(result.details).toMatchObject({ truncation: { truncated: true, truncatedBy: "bytes" } });
		const block = result.content[0];
		if (block.type !== "text") throw new Error("Expected text find output");
		expect(block.text).toContain("50.0KB limit reached");
	});

	it("rejects an unmounted search path", async () => {
		await expect(execute("find", { pattern: "*", path: "/unmounted" })).rejects.toThrow("Unmounted guest path");
	});

	it("honors cancellation before walking", async () => {
		await expect(execute("find", { pattern: "*" }, AbortSignal.abort())).rejects.toThrow("Operation aborted");
	});

	it("registers only the lower layer as a VFS mount and prepares overlays before tools run", async () => {
		await configureOverlay();
		const result = await execute("read", { path: `${OVERLAY_TARGET}/org/example/lib.jar` });
		expect(result.content).toEqual([{ type: "text", text: "artifact" }]);
		const mounts = vi.mocked(VM.create).mock.calls[0][0]?.vfs?.mounts ?? {};
		expect(Object.keys(mounts)).toEqual(["/workspace", LOWER_MOUNT]);
		expect(mounts[LOWER_MOUNT].readonly).toBe(true);
		expect((await mounts[LOWER_MOUNT].stat("/org/example/lib.jar")).isFile()).toBe(true);
		// The merged target is a guest path: nothing under it or under the internal lower mount reaches a host provider.
		expect(
			timeline.filter((entry) => entry.startsWith("vfs:/root") || entry.startsWith("vfs:/run/pi-ironbox")),
		).toEqual([]);
		// OverlayFS is checked first, the overlay is mounted, and only then do tools touch the target.
		const mounted = timeline.indexOf(MOUNT_COMMAND);
		expect(mounted).toBeGreaterThan(timeline.indexOf(OVERLAYFS_PROBE));
		expect(mounted).toBeGreaterThan(timeline.indexOf(PROC_FILESYSTEMS_READ));
		expect(mounted).toBeLessThan(timeline.indexOf(`fs:readFile ${OVERLAY_TARGET}/org/example/lib.jar`));
		expect(timeline.indexOf("fs:access /bin/bash")).toBeGreaterThan(mounted);
	});

	it("serves read, write, edit, ls, find, grep, and bash from one guest view of the overlay", async () => {
		await configureOverlay();
		await execute("ls", { path: OVERLAY_TARGET });
		expect(timeline).toContain(`fs:listDir ${OVERLAY_TARGET}`);

		const find = await execute("find", { pattern: "*.jar", path: OVERLAY_TARGET });
		expect(find.content).toEqual([{ type: "text", text: `${OVERLAY_TARGET}/org/example/lib.jar` }]);
		const grep = await execute("grep", { pattern: "artifact", path: OVERLAY_TARGET });
		expect(grep.content).toEqual([{ type: "text", text: "org/example/lib.jar:1: artifact" }]);

		await execute("write", { path: `${OVERLAY_TARGET}/NEW.txt`, content: "guest-only" });
		await execute("edit", { path: `${OVERLAY_TARGET}/NEW.txt`, edits: [{ oldText: "guest-only", newText: "edited" }] });
		const read = await execute("read", { path: `${OVERLAY_TARGET}/NEW.txt` });
		expect(read.content).toEqual([{ type: "text", text: "edited" }]);
		await execute("ls", { path: OVERLAY_TARGET });
		expect(timeline).toContain(`fs:writeFile ${OVERLAY_TARGET}/NEW.txt`);

		// Shell commands see the same guest path; nothing is rewritten to a host or workspace path.
		await execute("bash", { command: `cat ${OVERLAY_TARGET}/NEW.txt` });
		expect(timeline).toContain(`exec:/bin/sh -lc cat ${OVERLAY_TARGET}/NEW.txt`);
		expect(timeline.filter((entry) => entry.startsWith("vfs:/root"))).toEqual([]);
		// Guest writes never reach the host directory behind the lower layer.
		expect(await readdir(repository)).toEqual(["org"]);
	});

	it("closes the VM and fails startup instead of publishing it when an overlay cannot be mounted", async () => {
		await configureOverlay();
		execResults = (command) =>
			command[0] === "/bin/mount"
				? { exitCode: 32, stdout: "", stderr: `mount: ${OVERLAY_TARGET}: wrong fs type, bad option` }
				: undefined;
		await expect(execute("read", { path: `${OVERLAY_TARGET}/org/example/lib.jar` })).rejects.toThrow(
			`Overlay "maven-cache": could not mount the overlay at ${OVERLAY_TARGET} (exit 32): mount: ${OVERLAY_TARGET}: wrong fs type, bad option`,
		);
		expect(timeline.filter((entry) => entry === "close")).toHaveLength(1);
		// Every filesystem interaction belongs to the failed startup; the failed VM touches nothing afterwards.
		const failedMount = timeline.indexOf(MOUNT_COMMAND);
		expect(failedMount).toBeGreaterThan(-1);
		expect(timeline.slice(failedMount + 1).filter((entry) => entry.startsWith("fs:"))).toEqual([]);

		// The failed VM is not reused: the next call starts a fresh one, which succeeds once the fault is gone.
		execResults = undefined;
		const result = await execute("read", { path: `${OVERLAY_TARGET}/org/example/lib.jar` });
		expect(result.content).toEqual([{ type: "text", text: "artifact" }]);
		expect(VM.create).toHaveBeenCalledTimes(2);
		expect(timeline.filter((entry) => entry === MOUNT_COMMAND)).toHaveLength(2);
	});

	it("reports unsupported OverlayFS, closes the VM, and changes nothing else", async () => {
		await configureOverlay();
		procFilesystems = "nodev\text4\n";
		await expect(execute("read", { path: OVERLAY_TARGET })).rejects.toThrow(
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		);
		expect(
			timeline.filter((entry) => entry.startsWith("exec:") || entry.startsWith("fs:") || entry === "close"),
		).toEqual([OVERLAYFS_PROBE, PROC_FILESYSTEMS_READ, "close"]);
	});

	it("closes the VM on shutdown and prepares the overlays again for the next session", async () => {
		await configureOverlay();
		await execute("write", { path: `${OVERLAY_TARGET}/NEW.txt`, content: "guest-only" });
		await sessionShutdown(undefined, context());
		expect(timeline.filter((entry) => entry === "close")).toHaveLength(1);
		// The root disk with the upper layer is gone with the VM; the next session mounts the overlay afresh.
		guestFiles.delete(`${OVERLAY_TARGET}/NEW.txt`);
		await expect(execute("read", { path: `${OVERLAY_TARGET}/NEW.txt` })).rejects.toMatchObject({ code: "ENOENT" });
		expect(timeline.filter((entry) => entry === MOUNT_COMMAND)).toHaveLength(2);
	});

	it("keeps overlay targets that resemble host paths out of the writable workspace alias", async () => {
		const guestPath = `${workspace}/.guest-cache`;
		await configureOverlay(guestPath);
		guestFiles.set(`${guestPath}/artifact.txt`, "from the overlay");
		const result = await execute("read", { path: `${guestPath}/artifact.txt` });
		expect(result.content).toEqual([{ type: "text", text: "from the overlay" }]);
		const find = await execute("find", { pattern: "*.txt", path: guestPath });
		expect(find.content).toEqual([{ type: "text", text: `${guestPath}/artifact.txt` }]);
		expect(timeline).toContain(`fs:readFile ${guestPath}/artifact.txt`);
		expect(timeline).not.toContain("vfs:/workspace/.guest-cache/artifact.txt");
	});

	it("lists overlays with their sources and write semantics in /gondolin", async () => {
		await configureOverlay();
		const ctx = context();
		await command.handler("", ctx as unknown as ExtensionCommandContext);
		const text = vi.mocked(ctx.ui.notify).mock.calls.at(-1)?.[0] ?? "";
		expect(text).toContain(
			`Overlay maven-cache: ${OVERLAY_TARGET} ← read-only host ${await realpath(repository)}; writes are guest-only and discarded on shutdown or /reload`,
		);
		expect(text).toContain(
			"Overlay sources are readable by the agent; read-only prevents host changes, not disclosure",
		);
	});

	it("describes overlay paths and write semantics in the system prompt", async () => {
		await configureOverlay();
		const result = await beforeAgentStart(
			{
				type: "before_agent_start",
				systemPrompt: `Current working directory: ${workspace}`,
			} as unknown as BeforeAgentStartEvent,
			context(),
		);
		expect(result?.systemPrompt).toContain("Overlay mounts in the Gondolin VM");
		expect(result?.systemPrompt).toContain(`- ${OVERLAY_TARGET} ← ${await realpath(repository)}`);
		expect(result?.systemPrompt).toContain("discarded when the VM stops; host files are never changed");
	});

	it("keeps /gondolin and the system prompt free of overlay text when none is configured", async () => {
		const ctx = context();
		await command.handler("", ctx as unknown as ExtensionCommandContext);
		expect(vi.mocked(ctx.ui.notify).mock.calls.at(-1)?.[0]).not.toContain("Overlay");
		const result = await beforeAgentStart(
			{
				type: "before_agent_start",
				systemPrompt: `Current working directory: ${workspace}`,
			} as unknown as BeforeAgentStartEvent,
			context(),
		);
		expect(result?.systemPrompt).not.toContain("Overlay mounts");
	});
});
