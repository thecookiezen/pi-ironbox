// Verify global Gondolin mount configuration without starting a VM.

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	GUEST_WORKSPACE,
	loadGondolinMounts,
	OVERLAY_LOWER_ROOT,
	OVERLAY_STATE_ROOT,
	type OverlayPlan,
} from "../src/mounts.ts";

/** A minimal guest image directory: a manifest naming the three asset files Gondolin requires. */
async function writeImage(directory: string): Promise<string> {
	await mkdir(directory, { recursive: true });
	for (const asset of ["vmlinuz-virt", "initramfs.cpio.lz4", "rootfs.ext4"])
		await writeFile(path.join(directory, asset), asset);
	await writeFile(
		path.join(directory, "manifest.json"),
		JSON.stringify({
			assets: { kernel: "vmlinuz-virt", initramfs: "initramfs.cpio.lz4", rootfs: "rootfs.ext4" },
		}),
	);
	return directory;
}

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
			expect(result.overlays).toEqual([]);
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

	it("checks the sections in a fixed order, so several problems report the same first one", async () => {
		const problems = { rootfsSize: "0G", image: 42, readOnlyPaths: ["relative"], overlays: {} };
		const messages = [
			"rootfsSize must be",
			"image must be",
			"Directory path must be absolute",
			"overlays must be an array",
		];
		for (const [index, message] of messages.entries()) {
			await writeFile(configPath, JSON.stringify(Object.fromEntries(Object.entries(problems).slice(index))));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(message);
		}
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

	it("rejects read-only mounts over the internal overlay storage namespace", async () => {
		for (const directory of ["/run", OVERLAY_LOWER_ROOT, OVERLAY_STATE_ROOT, `${OVERLAY_STATE_ROOT}/cache/upper`]) {
			await writeFile(configPath, JSON.stringify({ readOnlyPaths: [directory] }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				"conflicts with Ironbox's internal overlay storage",
			);
		}
	});

	describe("image selection", () => {
		it("keeps Gondolin's default image when neither image nor provision is configured", async () => {
			for (const config of [undefined, {}, { readOnlyPaths: [reference] }]) {
				if (config) await writeFile(configPath, JSON.stringify(config));
				const result = await loadGondolinMounts(workspace, configPath);
				expect(result.image).toEqual({ source: "default" });
			}
		});

		it("declares Alpine packages to install, independent of the configured order and duplicates", async () => {
			await writeFile(
				configPath,
				JSON.stringify({ provision: { packages: ["maven", "git", "build-base", "openjdk21", "git"] } }),
			);
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.image).toEqual({
				source: "provision",
				packages: ["build-base", "git", "maven", "openjdk21"],
			});
		});

		it("selects an existing image directory by absolute path or ~/", async () => {
			const imageDir = await writeImage(path.join(root, "java-dev-image"));
			await writeFile(configPath, JSON.stringify({ image: imageDir }));
			expect((await loadGondolinMounts(workspace, configPath)).image).toEqual({ source: "image", image: imageDir });

			const homeRoot = await mkdtemp(path.join(homedir(), ".pi-ironbox-test-"));
			try {
				const homeImage = await writeImage(path.join(homeRoot, "java-dev-image"));
				await writeFile(configPath, JSON.stringify({ image: `~/${path.basename(homeRoot)}/java-dev-image` }));
				expect((await loadGondolinMounts(workspace, configPath)).image).toEqual({ source: "image", image: homeImage });
			} finally {
				await rm(homeRoot, { recursive: true, force: true });
			}
		});

		it.each(["java-dev:latest", "alpine-base", "9ec8f6c5-bd1f-5ac8-9bc2-2efd531c2359"])(
			"passes a Gondolin image selector through as written: %s",
			async (image) => {
				await writeFile(configPath, JSON.stringify({ image }));
				expect((await loadGondolinMounts(workspace, configPath)).image).toEqual({ source: "image", image });
			},
		);

		it.each([
			['{"image":42}', "image must be an absolute directory path"],
			['{"image":""}', "image must be an absolute directory path"],
			[
				'{"image":"images/java-dev"}',
				"image must be an absolute directory path, start with ~/, or be a Gondolin image selector",
			],
			['{"image":"team/java-dev:latest"}', "image must be an absolute directory path"],
			['{"image":"/missing/image"}', "image directory does not exist: /missing/image"],
			['{"provision":42}', "provision must be an object with a packages array"],
			['{"provision":{}}', "provision.packages must be a non-empty array of Alpine package names"],
			['{"provision":{"packages":"git"}}', "provision.packages must be a non-empty array of Alpine package names"],
			['{"provision":{"packages":[]}}', "provision.packages must be a non-empty array of Alpine package names"],
			[
				'{"provision":{"packages":[42]}}',
				'provision.packages[0] must be an Alpine package name such as "build-base" or "python3-dev"',
			],
			[
				'{"provision":{"packages":["git","--allow-untrusted"]}}',
				'provision.packages[1] must be an Alpine package name such as "build-base" or "python3-dev"',
			],
			[
				'{"provision":{"packages":["git=2.47.0"]}}',
				'provision.packages[0] must be an Alpine package name such as "build-base" or "python3-dev"',
			],
			[
				'{"provision":{"packages":["git@community"]}}',
				'provision.packages[0] must be an Alpine package name such as "build-base" or "python3-dev"',
			],
			['{"provision":{"packages":["git"],"imagePolicy":"always"}}', 'provision.imagePolicy must be "build-if-missing"'],
			[
				'{"provision":{"packages":["git"],"commands":["npm i -g typescript"]}}',
				"provision has an unsupported key: commands",
			],
			[
				'{"image":"java-dev:latest","provision":{"packages":["git"]}}',
				"image and provision cannot be combined: image selects an existing image, provision builds one from packages",
			],
		])("rejects invalid image configuration: %s", async (content, message) => {
			await writeFile(configPath, content);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				`Invalid Gondolin configuration ${configPath}`,
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(message);
		});

		it("rejects an image path that is a file or an incomplete image directory", async () => {
			const notes = path.join(reference, "notes.txt");
			await writeFile(configPath, JSON.stringify({ image: notes }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(`image is not a directory: ${notes}`);

			const incomplete = path.join(root, "incomplete");
			await mkdir(incomplete);
			await writeFile(configPath, JSON.stringify({ image: incomplete }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(`Missing guest assets in ${incomplete}`);
		});
	});

	describe("keepVmAlive", () => {
		it("is off when the configuration is absent, empty, or says so", async () => {
			for (const config of [undefined, {}, { keepVmAlive: false }, { readOnlyPaths: [reference] }]) {
				if (config) await writeFile(configPath, JSON.stringify(config));
				expect((await loadGondolinMounts(workspace, configPath)).keepVmAlive).toBe(false);
			}
		});

		it('reads "keepVmAlive": true beside the other settings', async () => {
			await writeFile(configPath, JSON.stringify({ keepVmAlive: true, readOnlyPaths: [reference] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.keepVmAlive).toBe(true);
			expect(result.readOnlyPaths).toEqual([reference]);
		});

		it.each([
			'{"keepVmAlive":"true"}',
			'{"keepVmAlive":"yes"}',
			'{"keepVmAlive":1}',
			'{"keepVmAlive":null}',
			'{"keepVmAlive":{}}',
		])("rejects a keepVmAlive that is not a boolean: %s", async (content) => {
			await writeFile(configPath, content);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				`Invalid Gondolin configuration ${configPath}`,
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow("keepVmAlive must be a boolean");
		});
	});

	describe("overlays", () => {
		let repository: string;

		beforeEach(async () => {
			repository = path.join(root, ".m2", "repository");
			await mkdir(path.join(repository, "org", "example"), { recursive: true });
			await writeFile(path.join(repository, "org", "example", "lib.jar"), "artifact");
			// A private sibling of the lower layer that must not become visible through the overlay.
			await writeFile(path.join(root, ".m2", "settings.xml"), "<servers>credentials</servers>");
		});

		const overlay = (overrides: Record<string, unknown> = {}) => ({
			name: "maven-cache",
			lowerPaths: [repository],
			guestPath: "/root/.m2/repository",
			...overrides,
		});

		it("plans read-only lower mounts, an ephemeral upper layer, and a work directory", async () => {
			await writeFile(configPath, JSON.stringify({ overlays: [overlay()] }));
			const result = await loadGondolinMounts(workspace, configPath);
			const expected: OverlayPlan = {
				name: "maven-cache",
				lowerLayers: [{ hostPath: await realpath(repository), mountPath: `${OVERLAY_LOWER_ROOT}/maven-cache/0` }],
				guestPath: "/root/.m2/repository",
				upperDir: `${OVERLAY_STATE_ROOT}/maven-cache/upper`,
				workDir: `${OVERLAY_STATE_ROOT}/maven-cache/work`,
			};
			expect(result.overlays).toEqual([expected]);
			// Only the internal lower path is a VFS mount. The merged target must stay resolved by the guest.
			expect(Object.keys(result.mounts)).toEqual([GUEST_WORKSPACE, expected.lowerLayers[0].mountPath]);
			const provider = result.mounts[expected.lowerLayers[0].mountPath];
			expect(provider.readonly).toBe(true);
			const handle = await provider.open("/org/example/lib.jar", "r");
			try {
				expect(await handle.readFile("utf8")).toBe("artifact");
			} finally {
				await handle.close();
			}
			await expect(provider.open("/settings.xml", "r")).rejects.toMatchObject({ code: "ENOENT" });
		});

		it("orders multiple lower layers so that the first takes precedence", async () => {
			const shared = path.join(root, "shared-repository");
			await mkdir(path.join(shared, "org", "example"), { recursive: true });
			await writeFile(path.join(shared, "org", "example", "lib.jar"), "shadowed");
			await writeFile(configPath, JSON.stringify({ overlays: [overlay({ lowerPaths: [repository, shared] })] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.overlays[0].lowerLayers).toEqual([
				{ hostPath: await realpath(repository), mountPath: `${OVERLAY_LOWER_ROOT}/maven-cache/0` },
				{ hostPath: await realpath(shared), mountPath: `${OVERLAY_LOWER_ROOT}/maven-cache/1` },
			]);
			expect(Object.keys(result.mounts)).toEqual([
				GUEST_WORKSPACE,
				`${OVERLAY_LOWER_ROOT}/maven-cache/0`,
				`${OVERLAY_LOWER_ROOT}/maven-cache/1`,
			]);
		});

		it("expands ~/ in lower paths", async () => {
			const homeRoot = await mkdtemp(path.join(homedir(), ".pi-ironbox-test-"));
			try {
				await writeFile(
					configPath,
					JSON.stringify({ overlays: [overlay({ lowerPaths: [`~/${path.basename(homeRoot)}`] })] }),
				);
				const result = await loadGondolinMounts(workspace, configPath);
				expect(result.overlays[0].lowerLayers).toEqual([
					{ hostPath: await realpath(homeRoot), mountPath: `${OVERLAY_LOWER_ROOT}/maven-cache/0` },
				]);
			} finally {
				await rm(homeRoot, { recursive: true, force: true });
			}
		});

		it("mounts a repeated lower path once", async () => {
			await writeFile(
				configPath,
				JSON.stringify({ overlays: [overlay({ lowerPaths: [repository, `${repository}/.`, repository] })] }),
			);
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.overlays[0].lowerLayers).toEqual([
				{ hostPath: await realpath(repository), mountPath: `${OVERLAY_LOWER_ROOT}/maven-cache/0` },
			]);
		});

		it("combines read-only mounts with overlays and keeps both", async () => {
			await writeFile(configPath, JSON.stringify({ readOnlyPaths: [reference], overlays: [overlay()] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.readOnlyPaths).toEqual([reference]);
			expect(Object.keys(result.mounts)).toEqual([GUEST_WORKSPACE, reference, `${OVERLAY_LOWER_ROOT}/maven-cache/0`]);
		});

		it("normalizes the configured target", async () => {
			await writeFile(configPath, JSON.stringify({ overlays: [overlay({ guestPath: "/root//.m2/./repository/" })] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.overlays[0].guestPath).toBe("/root/.m2/repository");
		});

		it.each([
			['{"overlays":{}}', "overlays must be an array of overlay objects"],
			['{"overlays":[42]}', "overlays[0] must be an object with name, lowerPaths, and guestPath"],
			['{"overlays":[{}]}', "overlays[0].name must be"],
			['{"overlays":[{"name":"cache"}]}', 'Overlay "cache": lowerPaths must be a non-empty array of directory paths'],
			['{"overlays":[{"name":"cache","lowerPaths":{}}]}', 'Overlay "cache": lowerPaths must be a non-empty array'],
			['{"overlays":[{"name":"cache","lowerPaths":[]}]}', 'Overlay "cache": lowerPaths must be a non-empty array'],
			[
				'{"overlays":[{"name":"cache","lowerPaths":[42]}]}',
				'Overlay "cache": lowerPaths entries must be a non-empty string',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["repository"]}]}',
				'Overlay "cache": Directory path must be absolute',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/missing"]}]}',
				'Overlay "cache": Could not resolve directory /missing',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/tmp"]}]}',
				'Overlay "cache": guestPath must be an absolute guest path',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/tmp"],"guestPath":"root/cache"}]}',
				'Overlay "cache": guestPath must be an absolute guest path',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/tmp"],"guestPath":"~/cache"}]}',
				'Overlay "cache": guestPath must be an absolute guest path',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/tmp"],"guestPath":"/root/cache\\n"}]}',
				'Overlay "cache": guestPath must not contain control characters',
			],
			[
				'{"overlays":[{"name":"cache","lowerPaths":["/tmp"],"guestPath":"/root/cache","options":[]}]}',
				"overlays[0] has an unsupported key: options",
			],
		])("rejects invalid overlay configuration: %s", async (content, message) => {
			await writeFile(configPath, content);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				`Invalid Gondolin configuration ${configPath}`,
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(message);
		});

		it("rejects files as lower layers", async () => {
			await writeFile(
				configPath,
				JSON.stringify({ overlays: [overlay({ lowerPaths: [path.join(repository, "org", "example", "lib.jar")] })] }),
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow('Overlay "maven-cache": Not a directory');
		});

		it.each(["", "a/b", "a b", "a:b", "a,b", ".hidden", "..", "-x", "cach\u00e9", "x".repeat(65)])(
			"rejects an overlay name that is not a safe path segment: %j",
			async (name) => {
				await writeFile(configPath, JSON.stringify({ overlays: [overlay({ name })] }));
				await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
					"overlays[0].name must be 1-64 characters",
				);
			},
		);

		it("rejects duplicate overlay names", async () => {
			await writeFile(
				configPath,
				JSON.stringify({
					overlays: [overlay(), overlay({ guestPath: "/root/.gradle" })],
				}),
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				'overlays[1]: Duplicate overlay name "maven-cache"',
			);
		});

		it.each([
			"/",
			"/bin",
			"/boot",
			"/dev",
			"/etc",
			"/lib",
			"/lib64",
			"/proc",
			"/run",
			"/sbin",
			"/sys",
			"/tmp",
			"/usr",
			"/var",
		])("rejects targets that shadow critical guest system locations: %s", async (guestPath) => {
			await writeFile(configPath, JSON.stringify({ overlays: [overlay({ guestPath })] }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
				'Overlay "maven-cache": target shadows a critical guest system location',
			);
		});

		it.each([
			["/workspace", "target conflicts with /workspace"],
			["/workspace/nested/cache", "target conflicts with /workspace"],
			["/data", "target overlaps the Gondolin mount /data"],
			["/data/cache", "target overlaps the Gondolin mount /data"],
			["/etc/gondolin", "target overlaps the Gondolin mount /etc/gondolin"],
			["/etc/gondolin/listeners", "target overlaps the Gondolin mount /etc/gondolin"],
			[OVERLAY_LOWER_ROOT, "target overlaps Ironbox's internal guest storage"],
			[`${OVERLAY_LOWER_ROOT}/maven-cache/0`, "target overlaps Ironbox's internal guest storage"],
			[OVERLAY_STATE_ROOT, "target overlaps Ironbox's internal guest storage"],
			["/var/lib/pi-ironbox", "target overlaps Ironbox's internal guest storage"],
			[`${OVERLAY_STATE_ROOT}/maven-cache/upper`, "target overlaps Ironbox's internal guest storage"],
			["/root/../var/lib/pi-ironbox/overlays", "target overlaps Ironbox's internal guest storage"],
		])("rejects target %s", async (guestPath, message) => {
			await writeFile(configPath, JSON.stringify({ overlays: [overlay({ guestPath })] }));
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(`Overlay "maven-cache": ${message}`);
		});

		it.each([
			"/root",
			"/home",
			"/root/.m2/repository",
			"/opt/cache",
			"/mnt/cache",
			"/srv/cache",
			"/usr/local/share/cache",
		])("accepts a target that leaves the guest system intact: %s", async (guestPath) => {
			await writeFile(configPath, JSON.stringify({ overlays: [overlay({ guestPath })] }));
			const result = await loadGondolinMounts(workspace, configPath);
			expect(result.overlays[0].guestPath).toBe(guestPath);
		});

		it("rejects targets inside or above a read-only mount", async () => {
			for (const guestPath of [`${reference}/nested`, reference, path.dirname(reference)]) {
				await writeFile(configPath, JSON.stringify({ readOnlyPaths: [reference], overlays: [overlay({ guestPath })] }));
				await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(
					`Overlay "maven-cache": target overlaps the read-only mount ${reference}`,
				);
			}
		});

		it.each([
			[
				["/root/.m2", "/root/.m2/repository"],
				'Overlay "gradle-cache": target overlaps overlay "maven-cache" (/root/.m2)',
			],
			[
				["/root/.m2/repository", "/root/.m2"],
				'Overlay "gradle-cache": target overlaps overlay "maven-cache" (/root/.m2/repository)',
			],
		])("rejects overlapping overlay targets: %j", async (guestPaths, message) => {
			await writeFile(
				configPath,
				JSON.stringify({
					overlays: [
						overlay({ guestPath: guestPaths[0] }),
						overlay({ name: "gradle-cache", guestPath: guestPaths[1] }),
					],
				}),
			);
			await expect(loadGondolinMounts(workspace, configPath)).rejects.toThrow(message);
		});
	});
});
