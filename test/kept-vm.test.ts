// Drive the extension as Pi loads it, with a fake where the registry decides who boots and who joins. With
// keepVmAlive set, a process's first session boots a VM or joins the one another process keeps for the
// directory; the VM stays up while Pi replaces the extension runtime (reload, new, resume, fork); it is closed
// on quit, replaced when what it was booted for changes, and lost with its owner. A "process" is a fresh copy of
// the extension's modules, as Pi imports them after /reload, so nothing may survive in module state. The
// configuration is the real loader's.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VM, VMOptions } from "@earendil-works/gondolin";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestIo } from "../src/guest.ts";
import { GUEST_WORKSPACE } from "../src/mounts.ts";
import { type RecordingGuestOptions, recordingGuest } from "./guest-fixture.ts";
import { apkInstalledDb, fakeSelectImage } from "./image-fixture.ts";
import { failureOf, fakeAcquireVm, until } from "./peers-fixture.ts";

type SessionStartReason = "startup" | "reload" | "new" | "resume" | "fork";
type SessionShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";
type ToolResult = { content: Array<{ type: string; text?: string }> };

/** One Pi process as this suite sees it: the extension over the process's VM factory, with a recording guest. */
type PiProcess = {
	/** The process's VM factory: called once for every VM the process boots. */
	createVm: ReturnType<typeof vi.fn<(options: VMOptions) => Promise<VM>>>;
	/** The guest of the VM the process booted: what its tools and a joiner's reach. */
	guest: ReturnType<typeof recordingGuest>;
	image: ReturnType<typeof fakeSelectImage>;
	statuses: () => Array<[string | undefined, string]>;
	notices: () => Array<[string, string]>;
	start(reason: SessionStartReason): Promise<void>;
	shutdown(reason: SessionShutdownReason): Promise<void>;
	execute(name: string, params: Record<string, unknown>): Promise<ToolResult>;
	/** Runs `/gondolin` and returns what it told the user. */
	gondolin(): Promise<string>;
	/** Makes the VM's file reads wait until the returned function is called. */
	holdReads(): () => void;
	/** How many file reads reached the VM so far. */
	reads(): number;
};

const GUEST_FILES = { "/workspace/src/app.ts": "project source" };
const OVERLAY_TARGET = "/root/.m2/repository";
const INSTALLED_DB_READ = "fs:readFile /lib/apk/db/installed";
/** Pi hands the event's reason to the lifecycle handlers. */
const REPLACED = ["reload", "new", "resume", "fork"] as const;

describe("a VM kept alive with keepVmAlive", () => {
	let root: string;
	let configPath: string;
	let workspace: string;
	let reference: string;
	let repository: string;
	let peers: ReturnType<typeof fakeAcquireVm>;
	let changeCwd: (directory: string) => void;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-kept-vm-"));
		configPath = path.join(root, "gondolin.json");
		workspace = path.join(root, "project");
		reference = path.join(root, "reference");
		repository = path.join(root, ".m2", "repository");
		await mkdir(workspace);
		await mkdir(reference);
		await mkdir(path.join(repository, "org", "example"), { recursive: true });
		await writeFile(path.join(reference, "notes.txt"), "reference data");
		await writeConfig({ keepVmAlive: true, readOnlyPaths: [reference] });
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		changeCwd = (directory) => vi.spyOn(process, "cwd").mockReturnValue(directory);
		changeCwd(workspace);
		peers = fakeAcquireVm();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	async function writeConfig(config: object): Promise<void> {
		await writeFile(configPath, JSON.stringify(config));
	}

	/**
	 * A Pi process starting in the current workspace: a fresh copy of the extension's modules over its own VM
	 * factory. `createVm` shared with an earlier runtime of the same process is what a replaced runtime has.
	 */
	async function piProcess(
		vmId: string,
		options: { createVm?: PiProcess["createVm"]; guest?: RecordingGuestOptions } = {},
	): Promise<PiProcess> {
		vi.resetModules();
		const { createExtension } = await import("../src/index.ts");
		const guest = recordingGuest({ files: GUEST_FILES, ...options.guest });
		let held: Promise<void> | undefined;
		let reads = 0;
		const io: GuestIo = {
			...guest.io,
			id: vmId,
			fs: {
				...guest.io.fs,
				readFile: ((...args: Parameters<GuestIo["fs"]["readFile"]>) => {
					reads++;
					const read = () => guest.io.fs.readFile(...args);
					return held ? held.then(read) : read();
				}) as GuestIo["fs"]["readFile"],
			},
		};
		const createVm =
			options.createVm ?? vi.fn(async (_options: VMOptions) => ({ ...io, close: guest.close }) as unknown as VM);
		const tools = new Map<string, ToolDefinition>();
		const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
		let command: Omit<RegisteredCommand, "sourceInfo"> | undefined;
		const image = fakeSelectImage();
		const ui = { notify: vi.fn(), setStatus: vi.fn(), theme: { fg: vi.fn((_tone: string, text: string) => text) } };
		createExtension({ createVm, selectImage: image.selectImage, acquireVm: peers.acquireVm })({
			registerTool: (tool: ToolDefinition) => {
				tools.set(tool.name, tool);
			},
			registerCommand: (name: string, registered: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
				command = { name, ...registered };
			},
			on: (event: string, handler: unknown) => {
				handlers[event] = handler as (event: unknown, ctx: unknown) => Promise<void>;
				return () => {};
			},
		} as unknown as ExtensionAPI);
		const context = () => ({ ui }) as unknown as ExtensionContext;
		const lifecycle = async (type: "session_start" | "session_shutdown", reason: string) => {
			const handler = handlers[type];
			if (!handler) throw new Error(`The extension registers no ${type} handler`);
			await handler({ type, reason }, context());
		};
		return {
			createVm,
			guest,
			image,
			gondolin: async () => {
				const before = ui.notify.mock.calls.length;
				await command?.handler("", context() as unknown as ExtensionCommandContext);
				const text = vi.mocked(ui.notify).mock.calls.slice(before).at(-1)?.[0];
				if (typeof text !== "string") throw new Error("/gondolin told the user nothing");
				return text;
			},
			statuses: () => vi.mocked(ui.theme.fg).mock.calls.map(([tone, text]) => [text, tone]),
			notices: () => vi.mocked(ui.notify).mock.calls.map(([text, level]) => [text, level] as [string, string]),
			start: (reason) => lifecycle("session_start", reason),
			shutdown: (reason) => lifecycle("session_shutdown", reason),
			execute: async (name, params) =>
				tools
					.get(name)!
					.execute(
						"test-call",
						params,
						undefined,
						undefined,
						context() as unknown as ExtensionToolContext,
					) as Promise<ToolResult>,
			holdReads: () => {
				let release!: () => void;
				held = new Promise<void>((resolve) => {
					release = resolve;
				});
				return release;
			},
			reads: () => reads,
		};
	}

	const text = (result: ToolResult): string => {
		const block = result.content[0];
		if (block.type !== "text" || block.text === undefined) throw new Error("Expected text output");
		return block.text;
	};
	const closed = (process: PiProcess) => process.guest.timeline.filter((entry) => entry === "close").length;

	it("boots a VM per process and closes it on shutdown, asking the peers for nothing, when keepVmAlive is not set", async () => {
		await writeConfig({ readOnlyPaths: [reference] });
		const a = await piProcess("vm-a");
		await a.start("startup");
		const b = await piProcess("vm-b");
		await b.start("startup");
		expect(a.createVm).toHaveBeenCalledTimes(1);
		expect(b.createVm).toHaveBeenCalledTimes(1);
		expect(peers.acquireVm).not.toHaveBeenCalled();
		await b.shutdown("reload");
		expect(closed(b)).toBe(1);
	});

	it("asks the peers for the VM of this workspace and plan at the first session, and boots one through createVm when nothing is kept", async () => {
		const owner = await piProcess("vm-a");
		expect(peers.acquireVm).not.toHaveBeenCalled();
		await owner.start("startup");
		expect(peers.acquireVm).toHaveBeenCalledTimes(1);
		const [request] = peers.acquireVm.mock.calls[0];
		expect(request.workspacePath).toBe(workspace);
		// The plan is the real loader's, the flag included.
		expect(request.plan).toMatchObject({
			keepVmAlive: true,
			readOnlyPaths: [reference],
			rootfsSize: "8G",
			overlays: [],
			image: { source: "default" },
		});
		expect(request.plan.mounts[GUEST_WORKSPACE]).toBeDefined();
		expect(request.plan.mounts[reference]).toBeDefined();
		// The boot is the same as without the flag.
		expect(owner.createVm).toHaveBeenCalledTimes(1);
		expect(owner.createVm.mock.calls[0][0]).toMatchObject({
			sessionLabel: "pi project",
			rootfs: { mode: "cow", size: "8G" },
			vfs: { mounts: request.plan.mounts },
		});
		expect(text(await owner.execute("read", { path: "src/app.ts" }))).toBe("project source");
		expect(owner.statuses().at(-1)).toEqual(["Gondolin: vm-a (/workspace)", "accent"]);
		expect(owner.notices().at(-1)?.[0]).toContain("Gondolin VM ready.");
		await owner.shutdown("quit");
	});

	it("lets a later process in the same directory join: it boots, builds, and prepares nothing, and its tools reach the kept VM", async () => {
		await writeConfig({
			keepVmAlive: true,
			provision: { packages: ["git"] },
			overlays: [{ name: "maven-cache", lowerPaths: [repository], guestPath: OVERLAY_TARGET }],
		});
		const owner = await piProcess("vm-a", {
			guest: { installedDb: apkInstalledDb("bash", "git"), emptyUntilMounted: [OVERLAY_TARGET] },
		});
		await owner.start("startup");
		expect(owner.image.builds).toBe(1);
		const prepared = owner.guest.timeline.length;

		const joiner = await piProcess("vm-b");
		await joiner.start("startup");
		expect(peers.acquireVm).toHaveBeenCalledTimes(2);
		expect(joiner.createVm).not.toHaveBeenCalled();
		// Nothing of what the owner did at boot happens again: no image is selected or built, and the kept VM is
		// neither asked for its packages nor mounted again.
		expect(joiner.image.calls).toEqual([]);
		expect(joiner.image.builds).toBe(0);
		const since = owner.guest.timeline.slice(prepared);
		expect(since.filter((entry) => entry.startsWith("exec:") || entry === INSTALLED_DB_READ)).toEqual([]);
		expect(text(await joiner.execute("read", { path: "src/app.ts" }))).toBe("project source");
		expect(owner.guest.timeline).toContain("fs:readFile /workspace/src/app.ts");
		expect(joiner.notices().at(-1)?.[0]).toContain("Gondolin VM ready.");
		await joiner.shutdown("quit");
		await owner.shutdown("quit");
	});

	it("has /gondolin report the kept VM's image to a joiner as its owner established it, confirming nothing itself", async () => {
		await writeConfig({ keepVmAlive: true, provision: { packages: ["git"] } });
		const owner = await piProcess("vm-a", { guest: { installedDb: apkInstalledDb("bash", "git") } });
		await owner.start("startup");
		expect(await owner.gondolin()).toContain("Image: /fake-cache/images/git (");

		const joiner = await piProcess("vm-b");
		await joiner.start("startup");
		expect(joiner.createVm).not.toHaveBeenCalled();
		// The joiner built and confirmed nothing, so it has nothing of its own to go by; what it shows is what its
		// owner established, as the registry entry it joined through tells it.
		expect(joiner.image.calls).toEqual([]);
		const report = await joiner.gondolin();
		expect(report).toContain(`Image: /fake-cache/images/git (`);
		expect(report).not.toContain("not prepared");
		await joiner.shutdown("quit");
		await owner.shutdown("quit");
	});

	it.each(REPLACED)(
		"keeps the VM its process booted across a runtime replaced for %s, and closes it when that process quits",
		async (reason) => {
			const owner = await piProcess("vm-a");
			await owner.start("startup");
			await owner.shutdown(reason);
			expect(closed(owner)).toBe(0);
			expect(owner.statuses()).not.toContainEqual(["Gondolin: stopping", "muted"]);

			const next = await piProcess("vm-a", { createVm: owner.createVm });
			await next.start(reason);
			// The same VM, without asking the peers or the factory again.
			expect(peers.acquireVm).toHaveBeenCalledTimes(1);
			expect(owner.createVm).toHaveBeenCalledTimes(1);
			expect(closed(owner)).toBe(0);
			expect(text(await next.execute("read", { path: "src/app.ts" }))).toBe("project source");

			await next.shutdown("quit");
			expect(closed(owner)).toBe(1);
			// Withdrawn with it: the next process boots its own.
			const other = await piProcess("vm-b");
			await other.start("startup");
			expect(other.createVm).toHaveBeenCalledTimes(1);
			await other.shutdown("quit");
		},
	);

	it.each(REPLACED)(
		"keeps a joined VM across a runtime replaced for %s, and only detaches from it when that process quits",
		async (reason) => {
			const owner = await piProcess("vm-a");
			await owner.start("startup");
			const joiner = await piProcess("vm-b");
			await joiner.start("startup");
			await joiner.shutdown(reason);
			expect(peers.detached).not.toHaveBeenCalled();
			expect(closed(owner)).toBe(0);

			const next = await piProcess("vm-b", { createVm: joiner.createVm });
			await next.start(reason);
			expect(peers.acquireVm).toHaveBeenCalledTimes(2);
			expect(joiner.createVm).not.toHaveBeenCalled();
			expect(text(await next.execute("read", { path: "src/app.ts" }))).toBe("project source");

			await next.shutdown("quit");
			expect(peers.detached).toHaveBeenCalledTimes(1);
			expect(closed(owner)).toBe(0);
			// The owner's VM is still there for the next process.
			const late = await piProcess("vm-c");
			await late.start("startup");
			expect(late.createVm).not.toHaveBeenCalled();
			await late.shutdown("quit");
			await owner.shutdown("quit");
		},
	);

	it.each([
		[
			"the configuration gained a mount",
			async () => {
				const added = path.join(root, "added");
				await mkdir(added);
				await writeConfig({ keepVmAlive: true, readOnlyPaths: [reference, added] });
			},
			async (process: PiProcess) => {
				// The new VM has the mount: a kept VM could not have taken it.
				const mounts = process.createVm.mock.calls[1][0].vfs?.mounts ?? {};
				expect(Object.keys(mounts).sort()).toEqual([GUEST_WORKSPACE, reference, path.join(root, "added")].sort());
			},
		],
		[
			"the session moved to another workspace",
			async () => {
				const other = path.join(root, "other-project");
				await mkdir(other);
				changeCwd(other);
			},
			async (process: PiProcess) => {
				expect(process.createVm.mock.calls[1][0].sessionLabel).toBe("pi other-project");
			},
		],
	])("closes the kept VM and boots a new one when, after a reload, %s", async (_change, change, expectBooted) => {
		const owner = await piProcess("vm-a");
		await owner.start("startup");
		await owner.shutdown("reload");
		await change();
		const next = await piProcess("vm-a", { createVm: owner.createVm });
		await next.start("reload");
		expect(closed(owner)).toBe(1);
		expect(peers.acquireVm).toHaveBeenCalledTimes(2);
		expect(owner.createVm).toHaveBeenCalledTimes(2);
		expectBooted(owner);
		expect(text(await next.execute("read", { path: "src/app.ts" }))).toBe("project source");
		await next.shutdown("quit");
	});

	it("boots its own VM when its configuration differs from the one the kept VM was booted from", async () => {
		const owner = await piProcess("vm-a");
		await owner.start("startup");
		await writeConfig({ keepVmAlive: true });
		const other = await piProcess("vm-b");
		await other.start("startup");
		expect(other.createVm).toHaveBeenCalledTimes(1);
		expect(Object.keys(other.createVm.mock.calls[0][0].vfs?.mounts ?? {})).toEqual([GUEST_WORKSPACE]);
		expect(closed(owner)).toBe(0);
		await other.shutdown("quit");
		await owner.shutdown("quit");
	});

	it.each(["quits", "dies"] as const)(
		"fails a joiner's call in flight when the owner %s, after which the joiner boots a VM of its own that later processes join",
		async (how) => {
			const owner = await piProcess("vm-a");
			await owner.start("startup");
			const joiner = await piProcess("vm-b");
			await joiner.start("startup");
			expect(joiner.createVm).not.toHaveBeenCalled();

			const release = owner.holdReads();
			const inFlight = failureOf(() => joiner.execute("read", { path: "src/app.ts" }));
			await until(() => owner.reads() === 1);
			if (how === "quits") await owner.shutdown("quit");
			else peers.crash();
			expect(await inFlight).toBeInstanceOf(Error);
			release();

			// Nothing is left to join: the joiner's next call boots a VM of its own and goes on there.
			expect(text(await joiner.execute("read", { path: "src/app.ts" }))).toBe("project source");
			expect(peers.acquireVm).toHaveBeenCalledTimes(3);
			expect(joiner.createVm).toHaveBeenCalledTimes(1);
			expect(joiner.guest.timeline).toContain("fs:readFile /workspace/src/app.ts");

			// Which is the VM the next process joins.
			const late = await piProcess("vm-c");
			await late.start("startup");
			expect(late.createVm).not.toHaveBeenCalled();
			expect(text(await late.execute("read", { path: "src/app.ts" }))).toBe("project source");
			await late.shutdown("quit");
			await joiner.shutdown("quit");
		},
	);
});
