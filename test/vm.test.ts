// Boot real Gondolin VMs through the extension and verify the overlay behavior end to end. Opt in with
// PI_IRONBOX_TEST_VM=1 on a host that can run the VM (QEMU/KVM or libkrun); the first run may need network
// access to download the guest image. The VM-free suites cover everything that does not need a real guest.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectToSession, findSession, VM } from "@earendil-works/gondolin";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import gondolinExtension, { createExtension } from "../src/index.ts";
import { createPeers } from "../src/peers.ts";
import { gondolinSelectImage } from "../src/provisioning.ts";
import { expectedOverlayScenario, overlayScenarioCommand, parseOverlayScenario } from "./overlay-scenario.ts";

const TARGET = "/root/.m2/repository";
const LOWER_MOUNT = "/run/pi-ironbox/lower/maven-cache/0";
// The first boot may download the guest image; later boots take seconds.
const BOOT_TIMEOUT = 10 * 60_000;

describe.runIf(process.env.PI_IRONBOX_TEST_VM === "1")("overlays in a real Gondolin VM", () => {
	let root: string;
	let workspace: string;
	let repository: string;
	let tools: Map<string, ToolDefinition>;
	let sessionShutdown: (event: unknown, ctx: ExtensionContext) => Promise<void>;
	let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
	let created: VM[];

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-vm-"));
		workspace = path.join(root, "project");
		repository = path.join(root, ".m2", "repository");
		await mkdir(workspace);
		await mkdir(path.join(repository, "org", "example"), { recursive: true });
		await writeFile(path.join(repository, "org", "example", "lib.jar"), "artifact");
		await writeFile(path.join(repository, "README.md"), "lower layer\n");
		// A private sibling of the lower layer that must not become visible through the overlay.
		await writeFile(path.join(root, ".m2", "settings.xml"), "<servers>credentials</servers>");
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		vi.spyOn(process, "cwd").mockReturnValue(workspace);
		created = [];
		const create = VM.create.bind(VM);
		vi.spyOn(VM, "create").mockImplementation(async (options) => {
			const vm = await create(options);
			created.push(vm);
			return vm;
		});
		tools = new Map();
		gondolinExtension({
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerCommand: (_name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
				command = options;
			},
			on: (event: string, handler: unknown) => {
				if (event === "session_shutdown") {
					sessionShutdown = handler as (event: unknown, ctx: ExtensionContext) => Promise<void>;
				}
				return () => {};
			},
		} as unknown as ExtensionAPI);
	});

	afterEach(async () => {
		await Promise.all(created.map((vm) => vm.close().catch(() => {})));
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	async function execute(name: string, params: Record<string, unknown>) {
		const context = {
			ui: { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, text: string) => text } },
		};
		return tools
			.get(name)!
			.execute("test-call", params, undefined, undefined, context as unknown as ExtensionToolContext);
	}

	const text = (result: { content: Array<{ type: string; text?: string }> }) => {
		const block = result.content[0];
		if (block.type !== "text" || block.text === undefined) throw new Error("Expected text output");
		return block.text;
	};

	async function configureOverlay(name: string, guestPath: string) {
		await writeFile(
			path.join(root, "gondolin.json"),
			JSON.stringify({ overlays: [{ name, lowerPaths: [repository], guestPath }] }),
		);
	}

	it(
		"serves host files through the merged view, keeps every change guest-local, and discards them on shutdown",
		async () => {
			await configureOverlay("maven-cache", TARGET);
			const library = `${TARGET}/org/example/lib.jar`;

			// Host files are readable through the merged target.
			expect(text(await execute("read", { path: library }))).toBe("artifact");
			expect(text(await execute("ls", { path: TARGET }))).toBe("org/");

			await execute("write", { path: `${TARGET}/NEW.txt`, content: "guest-only" });
			// File tools and shell commands observe the same view: a copy-up, a deletion, and a rename through
			// the shell are all visible to the tools afterwards, and the private sibling stays unreachable.
			const scenario = parseOverlayScenario(text(await execute("bash", { command: overlayScenarioCommand(TARGET) })));
			expect(scenario).toEqual(expectedOverlayScenario);
			await expect(execute("read", { path: library })).rejects.toThrow();
			expect(text(await execute("read", { path: `${TARGET}/README-moved.md` }))).toMatch(/^lower layer\nappended\n?$/);
			expect(text(await execute("ls", { path: TARGET }))).toBe("NEW.txt\norg/\nREADME-moved.md");
			expect(text(await execute("find", { pattern: "*.md", path: TARGET }))).toBe(`${TARGET}/README-moved.md`);
			expect(text(await execute("grep", { pattern: "appended", path: TARGET }))).toBe("README-moved.md:2: appended");

			// The host directory behind the lower layer is untouched.
			expect((await readdir(repository)).sort()).toEqual(["README.md", "org"]);
			expect(await readFile(path.join(repository, "README.md"), "utf8")).toBe("lower layer\n");
			expect(await readFile(path.join(repository, "org", "example", "lib.jar"), "utf8")).toBe("artifact");

			// Only the internal lower layer is a VFS mount; the target is a real OverlayFS mount in the guest.
			const mounts = vi.mocked(VM.create).mock.calls[0][0]?.vfs?.mounts ?? {};
			expect(Object.keys(mounts)).toEqual(["/workspace", LOWER_MOUNT]);
			const procMounts = text(await execute("bash", { command: `grep -F ' ${TARGET} overlay ' /proc/mounts` }));
			expect(procMounts).toContain(`lowerdir=${LOWER_MOUNT}`);
			expect(procMounts).toContain("upperdir=/var/lib/pi-ironbox/overlays/maven-cache/upper");

			// Shutdown discards the upper layer; the next session starts from the pristine host view.
			await sessionShutdown(undefined, {
				ui: { setStatus: vi.fn(), theme: { fg: (_color: string, value: string) => value } },
			} as unknown as ExtensionContext);
			await expect(execute("read", { path: `${TARGET}/NEW.txt` })).rejects.toThrow();
			expect(text(await execute("read", { path: library }))).toBe("artifact");
			expect(created).toHaveLength(2);
		},
		BOOT_TIMEOUT,
	);

	it(
		"fails startup with a contextual error and closes the VM when the target cannot be prepared",
		async () => {
			// /etc/motd is a file in the guest image, so the overlay directories cannot be created there.
			await configureOverlay("motd", "/etc/motd");
			await expect(execute("read", { path: "/etc/motd" })).rejects.toThrow(
				'Overlay "motd": could not create the overlay directories (exit 1)',
			);
			expect(created).toHaveLength(1);
			await expect(created[0].exec(["/bin/true"])).rejects.toThrow("closed");
		},
		BOOT_TIMEOUT,
	);

	// A second Pi process using the VM the first one keeps, over Gondolin's real session IPC and a real registry.
	// Only a real guest shows that a joiner's file tools reach guest paths through shell commands that work there.
	it.runIf(process.env.PI_IRONBOX_TEST_VM === "1")(
		"a later Pi process joins the VM the first one keeps: its tools reach the same guest, and the VM lives as long as its owner",
		async () => {
			await writeFile(
				path.join(root, "gondolin.json"),
				JSON.stringify({
					keepVmAlive: true,
					overlays: [{ name: "maven-cache", lowerPaths: [repository], guestPath: TARGET }],
				}),
			);
			const registryDir = path.join(root, "registry");
			/** A Pi process in the workspace: the extension over the spied VM factory and the real peers. */
			const load = async () => {
				const peers = createPeers({ registryDir, gondolin: { connectToSession, findSession } });
				const tools = new Map<string, ToolDefinition>();
				const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
				createExtension({
					createVm: (options) => VM.create(options),
					selectImage: gondolinSelectImage,
					acquireVm: peers.acquire,
				})({
					registerTool: (tool: ToolDefinition) => {
						tools.set(tool.name, tool);
					},
					registerCommand: () => {},
					on: (event: string, handler: unknown) => {
						handlers[event] = handler as (event: unknown, ctx: unknown) => Promise<void>;
						return () => {};
					},
				} as unknown as ExtensionAPI);
				const context = () =>
					({
						ui: { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, value: string) => value } },
					}) as unknown as ExtensionContext;
				return {
					start: async () => {
						const handler = handlers.session_start as (event: unknown, ctx: ExtensionContext) => Promise<void>;
						await handler({ type: "session_start", reason: "startup" }, context());
					},
					shutdown: async () => {
						const handler = handlers.session_shutdown as (event: unknown, ctx: ExtensionContext) => Promise<void>;
						await handler({ type: "session_shutdown", reason: "quit" }, context());
					},
					execute: (name: string, params: Record<string, unknown>) =>
						tools
							.get(name)!
							.execute("test-call", params, undefined, undefined, context() as unknown as ExtensionToolContext),
				};
			};
			const owner = await load();
			await owner.start();
			expect(created).toHaveLength(1);
			const library = `${TARGET}/org/example/lib.jar`;

			const joiner = await load();
			await joiner.start();
			// Nothing was booted for the joiner.
			expect(created).toHaveLength(1);

			// Guest paths: the joiner reads what the owner's VM holds, through commands run in that guest.
			const release = text(await joiner.execute("read", { path: "/etc/alpine-release" }));
			expect(release).toMatch(/^\d+\.\d+\.\d+\n?$/);
			expect(await created[0].fs.readFile("/etc/alpine-release", { encoding: "utf8" })).toBe(release);
			// The overlay's merged view exists in the guest alone: host files show through it, and a write made by
			// the joiner stays in the guest, where the owner sees it and the host does not.
			expect(text(await joiner.execute("read", { path: library }))).toBe("artifact");
			expect(text(await joiner.execute("ls", { path: TARGET }))).toBe("org/");
			await joiner.execute("write", { path: `${TARGET}/NEW.txt`, content: "written by the joiner" });
			expect(text(await owner.execute("ls", { path: TARGET }))).toBe("NEW.txt\norg/");
			expect((await readdir(repository)).sort()).toEqual(["org"]);
			// Shell commands run in that guest too.
			expect(
				text(await joiner.execute("bash", { command: "echo from-joiner > /tmp/joined.txt && cat /tmp/joined.txt" })),
			).toContain("from-joiner");
			expect(text(await owner.execute("read", { path: "/tmp/joined.txt" }))).toContain("from-joiner");

			// The joiner leaving changes nothing for the owner. The owner leaving ends the VM, with nothing left to
			// join: the next process boots its own.
			await joiner.shutdown();
			expect(text(await owner.execute("read", { path: "/tmp/joined.txt" }))).toContain("from-joiner");
			await owner.shutdown();
			await expect(created[0].exec(["/bin/true"])).rejects.toThrow("closed");
			const late = await load();
			await late.start();
			expect(created).toHaveLength(2);
			await expect(late.execute("read", { path: "/tmp/joined.txt" })).rejects.toThrow();
			await late.shutdown();
		},
		BOOT_TIMEOUT,
	);

	// Beyond what this suite needs, building requires Gondolin's host prerequisites (mke2fs, lz4, cpio) and
	// network access to Alpine's mirrors, so this test is opted into separately.
	it.runIf(process.env.PI_IRONBOX_TEST_IMAGE_BUILD === "1")(
		"builds an image with the declared packages, reuses it after a shutdown, and keeps session writes out of it",
		async () => {
			vi.stubEnv("XDG_CACHE_HOME", path.join(root, "cache"));
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["jq"] } }));
			const ui = () =>
				({
					waitForIdle: async () => {},
					ui: { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, value: string) => value } },
				}) as unknown as ExtensionCommandContext;
			const lastNotice = (ctx: ExtensionCommandContext) => vi.mocked(ctx.ui.notify).mock.calls.at(-1)?.[0] ?? "";

			// The first session builds the image, and only then boots it.
			expect(text(await execute("bash", { command: "jq --version" }))).toMatch(/^jq-\d/);
			const imagePath = vi.mocked(VM.create).mock.calls[0][0]?.sandbox?.imagePath as string;
			expect(imagePath).toMatch(/pi-ironbox[/\\]images[/\\][0-9a-f]{64}$/);
			const checksum = async () =>
				createHash("sha256")
					.update(await readFile(path.join(imagePath, "rootfs.ext4")))
					.digest("hex");
			const pristine = await checksum();

			// A session write lands on the temporary root disk and disappears with it; the image stays as built.
			await execute("bash", { command: "echo guest-only > /root/guest-only.txt" });
			await sessionShutdown(undefined, ui());
			await expect(execute("read", { path: "/root/guest-only.txt" })).rejects.toThrow();
			expect(text(await execute("bash", { command: "jq --version" }))).toMatch(/^jq-\d/);
			expect(created).toHaveLength(2);
			expect(await checksum()).toBe(pristine);

			// /gondolin reports the reuse, and a rebuild boots a new VM from the rebuilt image.
			const status = ui();
			await command!.handler("", status);
			expect(lastNotice(status)).toContain(`Image: ${imagePath} (reused from cache, built `);
			await command!.handler("image rebuild", ui());
			expect(created).toHaveLength(3);
			expect(text(await execute("bash", { command: "jq --version" }))).toMatch(/^jq-\d/);
		},
		30 * 60_000,
	);
});
