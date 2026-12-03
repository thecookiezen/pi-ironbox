// Exercise the extension as Pi loads it, without a VM: every registered tool reaches the Session's Guest and its
// files, the command and the system prompt describe the Guest, and the image commands drive the Session. The
// files themselves are guest.test.ts's. The extension is built by `createExtension` over a recording guest and
// the real image selection over a real cache directory, with a fake builder: nothing is mocked at the module.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VM, VMOptions } from "@earendil-works/gondolin";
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
import { createExtension } from "../src/index.ts";
import { selectImage } from "../src/provisioning.ts";
import { recordingGuest } from "./guest-fixture.ts";
import { apkInstalledDb, fakeBuilder, writeImageAssets } from "./image-fixture.ts";

const OVERLAY_TARGET = "/root/.m2/repository";
/** What the guest holds in every test: the project file, and an overlay's merged view once it is mounted. */
const GUEST_FILES = {
	"/workspace/src/app.ts": "project source",
	[`${OVERLAY_TARGET}/org/example/lib.jar`]: "artifact",
};
const REBUILT_ID = "f59d9a69-1f62-57e0-a392-6800d3dd021d";

describe("Gondolin tool routing and Pi wiring", () => {
	let root: string;
	let workspace: string;
	let reference: string;
	let repository: string;
	let tools: Map<string, ToolDefinition>;
	let command: Omit<RegisteredCommand, "sourceInfo">;
	let beforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>;
	let userBash: ExtensionHandler<UserBashEvent, UserBashEventResult>;
	let sessionShutdown: (event: unknown, ctx: ExtensionContext) => Promise<void>;
	/** The guest the VM factory returns; a test replaces it before the first tool call to change what the guest holds. */
	let guest: ReturnType<typeof recordingGuest>;
	/** The VM factory handed to the extension; what it was asked to boot is what the tests inspect. */
	let createVm: ReturnType<typeof vi.fn<(options: VMOptions) => Promise<VM>>>;
	let builder: ReturnType<typeof fakeBuilder>;
	const cacheRoot = () => path.join(root, "cache", "pi-ironbox");

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-tools-"));
		workspace = path.join(root, "project");
		reference = path.join(root, "reference docs");
		repository = path.join(root, ".m2", "repository");
		// The real configuration loader resolves these directories; what they hold is the recording guest's.
		await mkdir(workspace);
		await mkdir(reference);
		await mkdir(path.join(repository, "org", "example"), { recursive: true });
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [reference] }));
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		vi.spyOn(process, "cwd").mockReturnValue(workspace);
		guest = recordingGuest({ files: GUEST_FILES });
		createVm = vi.fn(async () => ({ ...guest.io, close: guest.close }) as unknown as VM);
		builder = fakeBuilder();
		tools = new Map();
		createExtension({
			createVm,
			// The real selection and cache, so that /gondolin sees real outcomes; only the builder is a fake.
			selectImage: (selection, options) => selectImage(selection, { ...options, cacheDir: cacheRoot(), builder }),
		})({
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

	async function execute(name: string, params: Record<string, unknown>, ctx?: ExtensionContext) {
		return tools.get(name)!.execute("test-call", params, undefined, undefined, ctx as unknown as ExtensionToolContext);
	}

	const context = () =>
		({
			ui: { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: (_color: string, text: string) => text } },
		}) as unknown as ExtensionContext;

	const text = (result: { content: Array<{ type: string; text?: string }> }) => {
		const block = result.content[0];
		if (block.type !== "text" || block.text === undefined) throw new Error("Expected text output");
		return block.text;
	};

	it.each([
		["read", { path: "src/app.ts" }, "fs:readFile /workspace/src/app.ts"],
		["write", { path: "src/new.ts", content: "written" }, "fs:writeFile /workspace/src/new.ts"],
		[
			"edit",
			{ path: "src/app.ts", edits: [{ oldText: "project", newText: "wired" }] },
			"fs:writeFile /workspace/src/app.ts",
		],
		["ls", { path: "src" }, "fs:listDir /workspace/src"],
		["find", { pattern: "*.ts" }, "fs:stat /workspace"],
		["grep", { pattern: "project source" }, "fs:readFile /workspace/src/app.ts"],
	])("routes %s through the Guest's files, with Pi's tool in front", async (name, params, recorded) => {
		await execute(name, params);
		expect(guest.timeline).toContain(recorded);
	});
	it("routes read and find so that find's results read back", async () => {
		const found = text(await execute("find", { pattern: "*.ts" }));
		expect(found).toBe("/workspace/src/app.ts");
		expect(text(await execute("read", { path: found }))).toBe("project source");
	});

	it("routes bash through the Guest's shell, started in /workspace", async () => {
		await execute("bash", { command: "cat src/app.ts" });
		// Pi's tool supplies the environment; Ironbox replaces the host TMPDIR and starts in /workspace.
		expect(guest.execs).toHaveLength(1);
		expect(guest.execs[0]).toMatchObject({
			command: ["/bin/bash", "-lc", "cat src/app.ts"],
			cwd: "/workspace",
			env: { TMPDIR: "/tmp" },
		});
	});

	it("starts the bash tool in /workspace under a parent mount: the wrapper gives Pi's tool /workspace as its cwd and forwards no context", async () => {
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [root] }));
		await execute("bash", { command: "pwd" }, { ...context(), cwd: workspace } as unknown as ExtensionContext);
		expect(guest.execs.at(-1)?.cwd).toBe("/workspace");
	});

	it("hands user shell commands the same shell operations, started in writable /workspace when a parent is mounted", async () => {
		await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ readOnlyPaths: [root] }));
		const result = await userBash(
			{ type: "user_bash", command: "pwd", excludeFromContext: false, cwd: workspace },
			undefined as unknown as ExtensionContext,
		);
		if (!result?.operations) throw new Error("Expected Gondolin bash operations");
		await result.operations.exec("pwd", workspace, { onData: () => {} });
		expect(guest.execs.at(-1)?.cwd).toBe("/workspace");
	});

	/** Declares one overlay over the host repository; the recording guest already holds its merged view. */
	async function configureOverlay() {
		await writeFile(
			path.join(root, "gondolin.json"),
			JSON.stringify({ overlays: [{ name: "maven-cache", lowerPaths: [repository], guestPath: OVERLAY_TARGET }] }),
		);
		// The target is empty until the boot mounts the overlay over it.
		guest = recordingGuest({ files: GUEST_FILES, emptyUntilMounted: [OVERLAY_TARGET] });
	}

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

	// The suite above covers sessions on Gondolin's default image; these start from a selected or prepared one.
	describe("images", () => {
		/** Starts a session through a tool call, optionally with a UI to report to. */
		const start = (ctx = context()) =>
			tools
				.get("find")!
				.execute("test-call", { pattern: "*.ts" }, undefined, undefined, ctx as unknown as ExtensionToolContext);
		const vmOptions = (call: number) => createVm.mock.calls[call][0]!;
		const lastNotice = (ctx: ExtensionContext, type?: string) =>
			vi
				.mocked(ctx.ui.notify)
				.mock.calls.filter(([, noticeType]) => !type || noticeType === type)
				.at(-1)?.[0];
		const statuses = (ctx: ExtensionContext) => vi.mocked(ctx.ui.setStatus).mock.calls.map(([, text]) => text);

		/** A guest that booted the prepared image: its package database lists the declared packages. */
		const bootedImage = (...packages: string[]) => {
			guest = recordingGuest({ files: GUEST_FILES, installedDb: apkInstalledDb("musl", "bash", ...packages) });
		};

		it("starts nothing on load and boots the prepared image that gondolin.json declares on the first tool call", async () => {
			await writeFile(
				path.join(root, "gondolin.json"),
				JSON.stringify({ provision: { packages: ["openjdk21", "git"] } }),
			);
			// Loading the extension built nothing and started nothing: invocations without a session stay cheap.
			expect(builder.buildAssets).not.toHaveBeenCalled();
			expect(createVm).not.toHaveBeenCalled();

			bootedImage("git", "openjdk21");
			await start();
			expect(builder.buildAssets).toHaveBeenCalledTimes(1);
			// The configuration file's directory and the real loader feed the Session.
			expect(vmOptions(0).sandbox?.imagePath).toMatch(new RegExp(`^${cacheRoot()}/images/[0-9a-f]{64}$`));
			expect(await readFile(path.join(vmOptions(0).sandbox?.imagePath as string, "manifest.json"), "utf8")).toContain(
				"openjdk21",
			);
		});

		it("reports a failed build on the UI and boots nothing", async () => {
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			builder.buildAssets.mockImplementationOnce(async () => {
				throw new Error("Missing required command: mke2fs (install e2fsprogs)");
			});
			const ctx = context();
			await expect(start(ctx)).rejects.toThrow(
				"Could not build the Gondolin image for packages [git]: Missing required command: mke2fs (install e2fsprogs)",
			);
			expect(createVm).not.toHaveBeenCalled();
			// The report is bound to the tool call's context: the Session's failure reaches the UI.
			expect(lastNotice(ctx, "error")).toContain("Could not build the Gondolin image for packages [git]");
			expect(lastNotice(ctx, "error")).toContain(`Build log: ${path.join(cacheRoot(), "logs")}`);
			expect(statuses(ctx).at(-1)).toBe("Gondolin: startup failed");
		});

		it("boots a configured image as selected, without building anything", async () => {
			const imageDir = path.join(root, "java-dev-image");
			await writeImageAssets(imageDir, { arch: "x86_64", distro: "alpine" });
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ image: imageDir }));
			await start();
			expect(vmOptions(0).sandbox).toEqual({ imagePath: imageDir });

			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ image: "java-dev:latest" }));
			await sessionShutdown(undefined, context());
			await start();
			expect(vmOptions(1).sandbox).toEqual({ imagePath: "java-dev:latest" });
			expect(builder.buildAssets).not.toHaveBeenCalled();
		});

		it("shows the selected image and the cache status in /gondolin", async () => {
			const status = async () => {
				const ctx = context();
				await command.handler("", ctx as unknown as ExtensionCommandContext);
				return lastNotice(ctx) ?? "";
			};
			expect(await status()).toContain("Image: Gondolin's default image (no image or provision configured)");

			const imageDir = path.join(root, "java-dev-image");
			await writeImageAssets(imageDir, { arch: "x86_64", distro: "alpine" });
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ image: imageDir }));
			await sessionShutdown(undefined, context());
			expect(await status()).toContain(`Image: ${imageDir} (configured image)`);

			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			bootedImage("git");
			await sessionShutdown(undefined, context());
			const text = await status();
			const imagePath = vmOptions(createVm.mock.calls.length - 1).sandbox?.imagePath as string;
			const logPath = path.join(cacheRoot(), "logs", `${path.basename(imagePath)}.log`);
			expect(text).toContain(`Image: ${imagePath} (built this session for [git]; log: ${logPath})`);
			await sessionShutdown(undefined, context());
			const reused = await status();
			expect(reused).toContain(`Image: ${imagePath} (reused from cache, built `);
			expect(reused).toContain(`; log: ${logPath})`);
		});

		it("rebuilds the provisioned image on /gondolin image rebuild, reports it, and continues the session on it", async () => {
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			bootedImage("git");
			await start();
			const imagePath = vmOptions(0).sandbox?.imagePath as string;
			builder.buildAssets.mockImplementationOnce(async (config, options) =>
				writeImageAssets(options.outputDir, config, { buildId: REBUILT_ID, mark: "rebuilt" }),
			);
			const ctx = { ...context(), waitForIdle: vi.fn(async () => {}) };

			await command.handler("image rebuild", ctx as unknown as ExtensionCommandContext);

			// The command waits for the agent before the Session replaces the Guest, and reports the result.
			expect(ctx.waitForIdle).toHaveBeenCalledTimes(1);
			expect(lastNotice(ctx)).toBe(`Gondolin image rebuilt for [git]: ${imagePath}`);
			expect(await readFile(path.join(imagePath, "rootfs.ext4"), "utf8")).toContain("rebuilt");
			expect((await execute("read", { path: "/workspace/src/app.ts" })).content).toEqual([
				{ type: "text", text: "project source" },
			]);
		});

		it("declines to rebuild when gondolin.json declares no packages", async () => {
			await start();
			const ctx = { ...context(), waitForIdle: vi.fn(async () => {}) };
			await command.handler("image rebuild", ctx as unknown as ExtensionCommandContext);
			expect(lastNotice(ctx, "warning")).toBe(
				`Nothing to rebuild: ${path.join(root, "gondolin.json")} does not declare provision.packages.`,
			);
			expect(ctx.waitForIdle).not.toHaveBeenCalled();
			expect(builder.buildAssets).not.toHaveBeenCalled();
			expect(guest.timeline).not.toContain("close");
		});

		it("shows the build log's location and its last lines on /gondolin image logs", async () => {
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			bootedImage("git");
			await start();
			const ctx = context();
			await command.handler("image logs", ctx as unknown as ExtensionCommandContext);

			const imagePath = vmOptions(0).sandbox?.imagePath as string;
			const text = lastNotice(ctx) ?? "";
			expect(text).toContain(`Build log: ${path.join(cacheRoot(), "logs", `${path.basename(imagePath)}.log`)}`);
			expect(text).toContain("Installing rootfs packages:");
			expect(text).toContain("Build complete!");
		});

		it("keeps the output of a failed build available without starting a VM for it", async () => {
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			builder.buildAssets.mockImplementationOnce(async (_config, _options, onLine) => {
				onLine("Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main");
				throw new Error("Missing required command: mke2fs (install e2fsprogs)");
			});
			await expect(start(context())).rejects.toThrow("mke2fs");
			createVm.mockClear();
			const ctx = context();
			await command.handler("image logs", ctx as unknown as ExtensionCommandContext);
			expect(lastNotice(ctx)).toContain("Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main");
			expect(createVm).not.toHaveBeenCalled();
		});

		it("keeps the build log of an image that was removed from the cache for lacking a package", async () => {
			await writeFile(path.join(root, "gondolin.json"), JSON.stringify({ provision: { packages: ["git"] } }));
			// Gondolin's builder skipped the package: the image was built and booted, and found lacking.
			bootedImage();
			await expect(start(context())).rejects.toThrow('The prepared image does not contain "git"');
			const imagePath = vmOptions(0).sandbox?.imagePath as string;
			expect(existsSync(imagePath)).toBe(false);
			createVm.mockClear();

			const ctx = context();
			await command.handler("image logs", ctx as unknown as ExtensionCommandContext);

			// The log of the build that produced the image is what explains the missing package.
			expect(lastNotice(ctx)).toContain(
				`Build log: ${path.join(cacheRoot(), "logs", `${path.basename(imagePath)}.log`)}`,
			);
			expect(lastNotice(ctx)).toContain("Installing rootfs packages:");
			expect(createVm).not.toHaveBeenCalled();
		});

		it("explains the arguments it understands and starts nothing for an unknown one", async () => {
			const ctx = context();
			await command.handler("image", ctx as unknown as ExtensionCommandContext);
			expect(lastNotice(ctx, "warning")).toBe("Usage: /gondolin [image rebuild | image logs]");
			expect(createVm).not.toHaveBeenCalled();
		});

		it("says when there is no build log to show", async () => {
			const ctx = context();
			await command.handler("image logs", ctx as unknown as ExtensionCommandContext);
			expect(lastNotice(ctx, "warning")).toBe(
				`No build log: ${path.join(root, "gondolin.json")} does not declare provision.packages.`,
			);
		});
	});
});
