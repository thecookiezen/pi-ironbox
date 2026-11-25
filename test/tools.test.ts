// Exercise Gondolin's registered find and read tools against real mount providers, without booting a VM.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type VirtualProvider, VM } from "@earendil-works/gondolin";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ExtensionToolContext,
	ToolDefinition,
	UserBashEvent,
	UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import gondolinExtension from "../src/index.ts";

describe("Gondolin find and read routing", () => {
	let root: string;
	let workspace: string;
	let reference: string;
	let tools: Map<string, ToolDefinition>;
	let userBash: ExtensionHandler<UserBashEvent, UserBashEventResult>;
	let shellCwds: (string | undefined)[];
	let shellEnvs: (Record<string, string> | undefined)[];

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
		vi.spyOn(VM, "create").mockImplementation(async (options) => {
			const mounts = options?.vfs?.mounts ?? {};
			function mounted(filePath: string): { provider: VirtualProvider; relative: string } {
				const mount = Object.keys(mounts).find((prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`));
				if (!mount) throw new Error(`Unmounted guest path: ${filePath}`);
				return { provider: mounts[mount], relative: filePath.slice(mount.length) || "/" };
			}
			// Only the VM surface used by find, read, and the startup shell probe is needed by this fixture.
			return {
				id: "test-vm",
				exec: (_args: string[], options?: { cwd?: string; env?: Record<string, string> }) => {
					shellCwds.push(options?.cwd);
					shellEnvs.push(options?.env);
					return Object.assign(Promise.resolve({ stdout: "/bin/sh", exitCode: 0 }), {
						output: async function* () {},
					});
				},
				fs: {
					async access(filePath: string) {
						const { provider, relative } = mounted(filePath);
						await provider.stat(relative);
					},
					async stat(filePath: string) {
						const { provider, relative } = mounted(filePath);
						return provider.stat(relative);
					},
					async listDir(filePath: string) {
						const { provider, relative } = mounted(filePath);
						return provider.readdir(relative);
					},
					async readFile(filePath: string, options?: { encoding?: BufferEncoding }) {
						const { provider, relative } = mounted(filePath);
						const handle = await provider.open(relative, "r");
						try {
							return await handle.readFile(options);
						} finally {
							await handle.close();
						}
					},
					async mkdir(filePath: string, options?: { recursive?: boolean }) {
						const { provider, relative } = mounted(filePath);
						return provider.mkdir(relative, options);
					},
					async writeFile(filePath: string, content: string) {
						const { provider, relative } = mounted(filePath);
						const handle = await provider.open(relative, "w");
						try {
							await handle.write(Buffer.from(content), 0, Buffer.byteLength(content), 0);
						} finally {
							await handle.close();
						}
					},
				},
			} as unknown as VM;
		});
		tools = new Map();
		gondolinExtension({
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerCommand: vi.fn(),
			on: (event: string, handler: unknown) => {
				// The registration name decides the handler's event and result types.
				if (event === "user_bash") userBash = handler as ExtensionHandler<UserBashEvent, UserBashEventResult>;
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
});
