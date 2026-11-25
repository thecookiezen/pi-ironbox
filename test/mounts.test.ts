// Verify global Gondolin mount configuration without starting a VM.

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUEST_WORKSPACE, loadGondolinMounts } from "../src/mounts.ts";

describe("Gondolin mount configuration", () => {
	let root: string;
	let workspace: string;
	let reference: string;
	let configPath: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-"));
		workspace = path.join(root, "project");
		reference = path.join(root, "reference");
		configPath = path.join(root, "gondolin.json");
		await mkdir(workspace);
		await mkdir(reference);
		await writeFile(path.join(reference, "notes.txt"), "reference data");
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("keeps the writable workspace when configuration is absent or empty", async () => {
		for (const config of [undefined, {}, { readOnlyPaths: [] }]) {
			if (config) await writeFile(configPath, JSON.stringify(config));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.readOnlyPaths).toEqual([]);
			expect(result.rootfsSize).toBe("8G");
			expect(Object.keys(result.mounts)).toEqual([GUEST_WORKSPACE]);
			expect(result.mounts[GUEST_WORKSPACE].readonly).toBe(false);
		}
	});

	it.each(["16G", "8192M", "1024K", "1T", "8589934592"])(
		"accepts a configured root disk size: %s",
		async (rootfsSize) => {
			await writeFile(configPath, JSON.stringify({ rootfsSize, readOnlyPaths: [reference] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.rootfsSize).toBe(rootfsSize);
			expect(result.readOnlyPaths).toEqual([reference]);
		},
	);

	it("mounts multiple directories at their absolute paths and rejects writes", async () => {
		const second = path.join(root, "second");
		await mkdir(second);
		await writeFile(configPath, JSON.stringify({ readOnlyPaths: [reference, second, `${reference}/.`] }));
		const result = await loadGondolinMounts(workspace, configPath);
		expect(result.readOnlyPaths).toEqual([reference, second]);
		const provider = result.mounts[reference];
		expect(provider.readonly).toBe(true);
		const handle = await provider.open("/notes.txt", "r");
		try {
			expect(await handle.readFile("utf8")).toBe("reference data");
			await expect(handle.write(Buffer.from("changed"), 0, 7, 0)).rejects.toMatchObject({ code: "EBADF" });
		} finally {
			await handle.close();
		}
		for (const flags of ["w", "a", "r+"]) {
			await expect(provider.open("/notes.txt", flags)).rejects.toMatchObject({ errno: 30 });
		}
		await expect(provider.mkdir("/new")).rejects.toMatchObject({ errno: 30 });
		await expect(provider.unlink("/notes.txt")).rejects.toMatchObject({ errno: 30 });
		await expect(provider.rename("/notes.txt", "/renamed.txt")).rejects.toMatchObject({ errno: 30 });
		expect(await readFile(path.join(reference, "notes.txt"), "utf8")).toBe("reference data");

		const writable = await result.mounts[GUEST_WORKSPACE].open("/output.txt", "w");
		try {
			await writable.writeFile("project changes");
		} finally {
			await writable.close();
		}
		expect(await readFile(path.join(workspace, "output.txt"), "utf8")).toBe("project changes");
	});

	it("expands ~/ and preserves symlink aliases as guest paths", async () => {
		const homeRoot = await mkdtemp(path.join(homedir(), ".pi-ironbox-test-"));
		try {
			const alias = path.join(root, "alias");
			await symlink(reference, alias);
			await writeFile(configPath, JSON.stringify({ readOnlyPaths: [`~/${path.basename(homeRoot)}`, alias] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.readOnlyPaths).toEqual([homeRoot, alias]);
			expect((await result.mounts[alias].stat("/notes.txt")).isFile()).toBe(true);
		} finally {
			await rm(homeRoot, { recursive: true, force: true });
		}
	});

	it.each([
		"{",
		"null",
		"[]",
		'{"readOnlyPaths":"/tmp"}',
		'{"readOnlyPaths":[42]}',
		'{"readOnlyPaths":[""]}',
		'{"readOnlyPaths":["relative/path"]}',
		'{"readOnlyPath":[]}',
		'{"rootfsSize":null}',
		'{"rootfsSize":8}',
		'{"rootfsSize":""}',
		'{"rootfsSize":"0G"}',
		'{"rootfsSize":"-1G"}',
		'{"rootfsSize":"1.5G"}',
		'{"rootfsSize":"wrong"}',
	])("rejects invalid configuration with the file path: %s", async (content) => {
		await writeFile(configPath, content);
		await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(configPath);
	});

	it("rejects missing directories and files instead of silently skipping mounts", async () => {
		for (const directory of [path.join(root, "missing"), path.join(reference, "notes.txt")]) {
			await writeFile(configPath, JSON.stringify({ readOnlyPaths: [directory] }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(configPath);
		}
	});

	it("allows parent mounts, including symlink aliases, while keeping only the workspace mount writable", async () => {
		const alias = path.join(root, "parent-alias");
		await symlink(root, alias);
		await writeFile(configPath, JSON.stringify({ readOnlyPaths: [root, alias] }));
		const result = await loadGondolinMounts(workspace, configPath);
		expect(result.readOnlyPaths).toEqual([root, alias]);
		await writeFile(path.join(workspace, "notes.txt"), "project data");
		for (const mount of [root, alias]) {
			const provider = result.mounts[mount];
			expect(provider.readonly).toBe(true);
			const handle = await provider.open("/project/notes.txt", "r");
			try {
				expect(await handle.readFile("utf8")).toBe("project data");
			} finally {
				await handle.close();
			}
			await expect(provider.open("/project/notes.txt", "w")).rejects.toMatchObject({ errno: 30 });
			await expect(provider.open("/reference/notes.txt", "w")).rejects.toMatchObject({ errno: 30 });
		}
		const writable = await result.mounts[GUEST_WORKSPACE].open("/notes.txt", "w");
		try {
			await writable.writeFile("project changes");
		} finally {
			await writable.close();
		}
		expect(await readFile(path.join(workspace, "notes.txt"), "utf8")).toBe("project changes");
	});

	it("rejects the workspace itself, descendants, and symlink aliases to either", async () => {
		const child = path.join(workspace, "child");
		const alias = path.join(root, "workspace-alias");
		await mkdir(child);
		const childAlias = path.join(root, "child-alias");
		await symlink(workspace, alias);
		await symlink(child, childAlias);
		for (const directory of [workspace, child, alias, childAlias]) {
			await writeFile(configPath, JSON.stringify({ readOnlyPaths: [directory] }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow("overlaps the writable workspace");
		}
	});

	it.each(["/", "/workspace", "/workspace/nested"])("rejects guest workspace conflicts: %s", async (directory) => {
		await writeFile(configPath, JSON.stringify({ readOnlyPaths: [directory] }));
		await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow("Mount conflicts with /workspace");
	});

	it("reports configuration read failures other than a missing file", async () => {
		await mkdir(configPath);
		await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
			`Could not read Gondolin configuration ${configPath}`,
		);
	});
});
