// Drive the Session through its interface with fakes for its three dependencies: no Pi, no VM, no gondolin.json.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAssets, type VirtualProvider, type VM, type VMOptions } from "@earendil-works/gondolin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GondolinMounts, OVERLAY_LOWER_ROOT, OVERLAY_STATE_ROOT, type OverlayPlan } from "../src/mounts.ts";
import type { PreparedImage } from "../src/provisioning.ts";
import { createSession, NothingToRebuildError, type Session, type SessionReport } from "../src/session.ts";
import { type RecordingGuestOptions, recordingGuest } from "./guest-fixture.ts";
import { apkInstalledDb, buildOutput, writeImageAssets } from "./image-fixture.ts";

// Gondolin's real builder needs host tooling and network access; a fake stands in for it.
vi.mock("@earendil-works/gondolin", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/gondolin")>()),
	buildAssets: vi.fn(),
}));

const OVERLAY_TARGET = "/root/.m2/repository";
const OVERLAY_UPPER = `${OVERLAY_STATE_ROOT}/maven-cache/upper`;
const OVERLAY_WORK = `${OVERLAY_STATE_ROOT}/maven-cache/work`;
const LOWER_MOUNT = `${OVERLAY_LOWER_ROOT}/maven-cache/0`;
const MOUNT_COMMAND = `exec:/bin/mount -t overlay overlay -o lowerdir=${LOWER_MOUNT},upperdir=${OVERLAY_UPPER},workdir=${OVERLAY_WORK} -- ${OVERLAY_TARGET}`;
const OVERLAY_PROBE = "exec:/sbin/modprobe overlay";
const PROC_FILESYSTEMS_READ = "fs:readFile /proc/filesystems";
const INSTALLED_DB_READ = "fs:readFile /lib/apk/db/installed";
const SHELL_PROBE = "fs:access /bin/bash";
const REBUILT_ID = "f59d9a69-1f62-57e0-a392-6800d3dd021d";

/** Lets pending promises run, then checks `condition` by polling: a rebuild reaches its VM only after its build. */
async function until(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
	expect(condition()).toBe(true);
}

const mavenCache: OverlayPlan = {
	name: "maven-cache",
	lowerLayers: [{ hostPath: "/host/.m2/repository", mountPath: LOWER_MOUNT }],
	guestPath: OVERLAY_TARGET,
	upperDir: OVERLAY_UPPER,
	workDir: OVERLAY_WORK,
};

const plan = (overrides: Partial<GondolinMounts> = {}): GondolinMounts => ({
	mounts: {},
	readOnlyPaths: [],
	rootfsSize: "8G",
	overlays: [],
	image: { source: "default" },
	...overrides,
});

const provision = plan({ image: { source: "provision", packages: ["git"] } });

/** The prepared image the Session's outcome names, which every image test expects to be ready. */
function readyImage(session: Session): PreparedImage {
	const { imageOutcome } = session.snapshot();
	if (imageOutcome?.status !== "ready")
		throw new Error(`Expected a ready image, not ${imageOutcome?.status ?? "none"}`);
	return imageOutcome.image;
}

/** The Session with recording fakes; `timeline` interleaves the three dependencies and the guest in call order. */
function harness(cacheRoot: string) {
	const timeline: string[] = [];
	const report: SessionReport = { status: vi.fn(), notify: vi.fn() };
	const statuses = () => vi.mocked(report.status).mock.calls.map(([text, tone]) => [text, tone]);
	const notices = () => vi.mocked(report.notify).mock.calls.map(([text, level]) => [text, level]);
	let current = plan();
	let guestOptions: RecordingGuestOptions = {};
	const created: ReturnType<typeof recordingGuest>[] = [];
	const loadPlan = vi.fn(async () => {
		timeline.push("loadPlan");
		return current;
	});
	const createVm = vi.fn(async (options: VMOptions) => {
		timeline.push(`createVm:${options.sessionLabel}`);
		const recorded = recordingGuest(guestOptions, timeline);
		created.push(recorded);
		return { ...recorded.io, close: recorded.close } as unknown as VM;
	});
	const session = createSession({ createVm, loadPlan, report, workspacePath: "/host/project" });
	return {
		session,
		createVm,
		loadPlan,
		created,
		timeline,
		statuses,
		notices,
		setPlan: (next: GondolinMounts) => {
			current = next;
		},
		setGuest: (options: RecordingGuestOptions) => {
			guestOptions = options;
		},
		cacheRoot,
	};
}

describe("session", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-session-"));
		vi.stubEnv("XDG_CACHE_HOME", path.join(root, "cache"));
		vi.mocked(buildAssets).mockReset();
		vi.mocked(buildAssets).mockImplementation(async (config, options) => {
			// Like Gondolin, the builder reports its progress on stderr only.
			for (const line of buildOutput("git")) process.stderr.write(`${line}\n`);
			return writeImageAssets(options.outputDir, config);
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	const harnessFor = () => harness(path.join(root, "cache", "pi-ironbox"));

	it("starts from no Guest and Gondolin's default image", () => {
		expect(harnessFor().session.snapshot()).toEqual({
			guest: undefined,
			image: { source: "default" },
			imageOutcome: undefined,
		});
	});

	it("publishes a Guest only once the plan, the VM, the overlays, and the shell are ready", async () => {
		const h = harnessFor();
		h.setPlan(plan({ overlays: [mavenCache] }));
		const guest = await h.session.guest();
		expect(h.timeline).toEqual([
			"loadPlan",
			"createVm:pi project",
			OVERLAY_PROBE,
			PROC_FILESYSTEMS_READ,
			`fs:listDir ${OVERLAY_TARGET}`,
			`fs:mkdir ${OVERLAY_UPPER}`,
			`fs:mkdir ${OVERLAY_WORK}`,
			`fs:mkdir ${OVERLAY_TARGET}`,
			MOUNT_COMMAND,
			SHELL_PROBE,
		]);
		// The published Guest is the VM's id, its shell, its plan, and its files — nothing below to reach for.
		expect(guest).toMatchObject({ id: "test-vm", shell: "/bin/bash", plan: plan({ overlays: [mavenCache] }) });
		expect(Object.keys(guest).sort()).toEqual(["bash", "files", "id", "plan", "shell"]);
		expect(h.session.snapshot()).toEqual({ guest, image: { source: "default" }, imageOutcome: undefined });
		expect(h.statuses()).toEqual([
			["Gondolin: starting /workspace", "accent"],
			["Gondolin: test-vm (/workspace)", "accent"],
		]);
		expect(h.notices()).toEqual([["Gondolin VM ready. /host/project is mounted at /workspace.", "info"]]);
		expect(h.created[0].close).not.toHaveBeenCalled();
		// The running Guest is returned as is: nothing is loaded or created again.
		expect(await h.session.guest()).toBe(guest);
		expect(h.timeline).toHaveLength(10);
	});

	it("passes the plan's root disk size and mounts to the VM, and no image when none is selected", async () => {
		const h = harnessFor();
		const mounts = { "/reference": {} as VirtualProvider };
		h.setPlan(plan({ rootfsSize: "16G", mounts, readOnlyPaths: ["/reference"] }));
		await h.session.guest();
		expect(h.createVm.mock.calls[0][0]).toEqual({
			sessionLabel: "pi project",
			rootfs: { mode: "cow", size: "16G" },
			tmpfs: {},
			env: { TMPDIR: "/tmp" },
			vfs: { mounts },
		});
	});

	it("touches nothing in the guest beyond the shell probe when no overlay is configured", async () => {
		const h = harnessFor();
		await h.session.guest();
		expect(h.timeline).toEqual(["loadPlan", "createVm:pi project", SHELL_PROBE]);
	});

	it("falls back to BusyBox sh when the guest has no bash", async () => {
		const h = harnessFor();
		h.setGuest({ bash: false });
		expect((await h.session.guest()).shell).toBe("/bin/sh");
	});

	it("shares one boot among concurrent callers", async () => {
		const h = harnessFor();
		const [first, second] = await Promise.all([h.session.guest(), h.session.guest()]);
		expect(h.createVm).toHaveBeenCalledTimes(1);
		expect(first).toBe(second);
		expect(h.session.snapshot().guest).toBe(first);
	});

	it.each([
		["loading the plan", "Invalid Gondolin configuration /host/gondolin.json: readOnlyPaths must be an array"],
		["creating the VM", "QEMU not found"],
		["confirming the packages", 'The prepared image does not contain "git"'],
		[
			"finding OverlayFS",
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		],
		[
			"mounting an overlay",
			`Overlay "maven-cache": could not mount the overlay at ${OVERLAY_TARGET} (exit 32): mount: wrong fs type, bad option`,
		],
	])(
		"a boot that fails at %s closes the VM, publishes nothing, reports, and the next call tries again",
		async (step, message) => {
			const h = harnessFor();
			switch (step) {
				case "loading the plan":
					h.loadPlan.mockRejectedValueOnce(new Error(message));
					break;
				case "creating the VM":
					h.createVm.mockRejectedValueOnce(new Error(message));
					break;
				case "confirming the packages":
					h.setPlan(provision);
					h.setGuest({ installedDb: apkInstalledDb("bash") });
					break;
				case "finding OverlayFS":
					h.setPlan(plan({ overlays: [mavenCache] }));
					h.setGuest({ procFilesystems: "nodev\text4\n" });
					break;
				case "mounting an overlay":
					h.setPlan(plan({ overlays: [mavenCache] }));
					h.setGuest({
						exec: (command) =>
							command[0] === "/bin/mount" ? { exitCode: 32, stderr: "mount: wrong fs type, bad option" } : undefined,
					});
					break;
			}

			await expect(h.session.guest()).rejects.toThrow(message);
			expect(h.session.snapshot().guest).toBeUndefined();
			expect(h.statuses().at(-1)).toEqual(["Gondolin: startup failed", "error"]);
			expect(h.notices().at(-1)?.[0]).toContain(`Gondolin: startup failed: ${message}`);
			expect(h.notices().at(-1)?.[1]).toBe("error");
			if (step === "loading the plan" || step === "creating the VM") {
				expect(h.createVm).toHaveBeenCalledTimes(step === "creating the VM" ? 1 : 0);
			}
			if (step === "confirming the packages" || step === "finding OverlayFS" || step === "mounting an overlay") {
				// A VM that was created is closed, and nothing runs in the guest after the failure.
				expect(h.created[0].close).toHaveBeenCalledTimes(1);
				expect(h.timeline.slice(h.timeline.indexOf("close"))).toHaveLength(1);
			}
			if (step === "confirming the packages") {
				// The image that lacked a package is gone from the cache, and the outcome says which packages.
				expect(h.session.snapshot().imageOutcome).toMatchObject({ status: "missing", missing: ["git"] });
			}
			if (step === "mounting an overlay") expect(h.timeline).not.toContain(SHELL_PROBE);

			// The failure is not sticky: the next call boots from scratch.
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			expect((await h.session.guest()).shell).toBe("/bin/bash");
			expect(h.created.at(-1)?.close).not.toHaveBeenCalled();
		},
	);

	it("confirms the declared packages in the booted guest before anything else runs there", async () => {
		const h = harnessFor();
		h.setPlan(plan({ overlays: [mavenCache], image: provision.image }));
		h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
		await h.session.guest();
		expect(h.timeline.indexOf(INSTALLED_DB_READ)).toBeGreaterThan(h.timeline.indexOf("createVm:pi project"));
		expect(h.timeline.indexOf(INSTALLED_DB_READ)).toBeLessThan(h.timeline.indexOf(OVERLAY_PROBE));
		expect(h.timeline.indexOf(SHELL_PROBE)).toBeGreaterThan(h.timeline.indexOf(MOUNT_COMMAND));
	});

	it("boots a selected image as is, without building anything", async () => {
		const h = harnessFor();
		const imageDir = path.join(root, "java-dev-image");
		await writeImageAssets(imageDir, { arch: "x86_64", distro: "alpine" });
		h.setPlan(plan({ image: { source: "image", image: imageDir } }));
		await h.session.guest();
		expect(h.createVm.mock.calls[0][0].sandbox).toEqual({ imagePath: imageDir });
		expect(h.session.snapshot().image).toEqual({ source: "image", image: imageDir });
		expect(buildAssets).not.toHaveBeenCalled();
	});

	it("builds a prepared image the first time, reports the progress, and reuses it after a shutdown", async () => {
		const h = harnessFor();
		h.setPlan(provision);
		h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
		await h.session.guest();
		const { image, imageOutcome } = h.session.snapshot();
		expect(image).toEqual({ source: "provision", packages: ["git"] });
		expect(imageOutcome).toMatchObject({ status: "ready", image: { status: "built", packages: ["git"] } });
		const { imagePath } = readyImage(h.session);
		expect(imagePath).toMatch(new RegExp(`^${h.cacheRoot}/images/[0-9a-f]{64}$`));
		expect(h.createVm.mock.calls[0][0].sandbox).toEqual({ imagePath });
		expect(h.notices()[0]).toEqual([
			"Gondolin: preparing an image with git. Building takes several minutes; the status line shows progress and /gondolin image logs the output.",
			"info",
		]);
		expect(h.statuses()).toContainEqual([
			"Gondolin: building image for [git]: Creating rootfs ext4 image...",
			"accent",
		]);

		await h.session.shutdown();
		await h.session.guest();
		expect(h.session.snapshot().imageOutcome).toMatchObject({ status: "ready", image: { status: "reused" } });
		expect(h.createVm.mock.calls[1][0].sandbox).toEqual({ imagePath });
		expect(buildAssets).toHaveBeenCalledTimes(1);
	});

	it("keeps a failed build's log in the image outcome, boots nothing, and builds again on the next call", async () => {
		const h = harnessFor();
		h.setPlan(provision);
		vi.mocked(buildAssets).mockImplementationOnce(async () => {
			process.stderr.write("Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main\n");
			throw new Error("Missing required command: mke2fs (install e2fsprogs)");
		});
		await expect(h.session.guest()).rejects.toThrow(
			"Could not build the Gondolin image for packages [git]: Missing required command: mke2fs (install e2fsprogs)",
		);
		const { image, imageOutcome, guest } = h.session.snapshot();
		expect(guest).toBeUndefined();
		expect(image).toEqual({ source: "provision", packages: ["git"] });
		if (imageOutcome?.status !== "failed") throw new Error("Expected the failed build's outcome");
		expect(imageOutcome.logPath).toMatch(new RegExp(`^${h.cacheRoot}/logs/[0-9a-f]{64}\\.log$`));
		expect(await readFile(imageOutcome.logPath, "utf8")).toBe(
			"Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main\n",
		);
		expect(h.createVm).not.toHaveBeenCalled();

		h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
		await h.session.guest();
		expect(h.session.snapshot().imageOutcome).toMatchObject({ status: "ready", image: { status: "built" } });
	});

	it("shortens a long build progress line to the status line's room", async () => {
		const h = harnessFor();
		h.setPlan(provision);
		vi.mocked(buildAssets).mockImplementationOnce(async (config, options) => {
			process.stderr.write(`${"x".repeat(200)}\n`);
			return writeImageAssets(options.outputDir, config);
		});
		h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
		await h.session.guest();
		const [line, tone] = h.statuses().find(([text]) => text?.includes("building image")) ?? [];
		expect(tone).toBe("accent");
		// Only the build's line is shortened; the prefix that names the image stays.
		const progress = line?.slice("Gondolin: building image for [git]: ".length) ?? "";
		expect(progress.length).toBe(120);
		expect(progress.endsWith("…")).toBe(true);
		expect(progress.startsWith("xxxx")).toBe(true);
	});

	it("shutdown closes the Guest, shows stopping, and leaves no Guest; the next call boots again", async () => {
		const h = harnessFor();
		const first = await h.session.guest();
		await h.session.shutdown();
		expect(h.created[0].close).toHaveBeenCalledTimes(1);
		expect(h.session.snapshot().guest).toBeUndefined();
		expect(h.statuses().slice(-2)).toEqual([
			["Gondolin: stopping", "muted"],
			[undefined, "muted"],
		]);
		const second = await h.session.guest();
		expect(h.createVm).toHaveBeenCalledTimes(2);
		expect(second).not.toBe(first);
		expect(h.session.snapshot().guest).toBe(second);
	});

	it("shutdown with no Guest and nothing in flight touches nothing and reports nothing", async () => {
		const h = harnessFor();
		await h.session.shutdown();
		expect(h.createVm).not.toHaveBeenCalled();
		expect(h.statuses()).toEqual([]);
	});

	it("shutdown during an in-flight boot closes the VM that boot produces", async () => {
		const h = harnessFor();
		let release!: () => void;
		const creating = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.createVm.mockImplementationOnce(async () => {
			await creating;
			const recorded = recordingGuest({}, h.timeline);
			h.created.push(recorded);
			return { ...recorded.io, close: recorded.close } as unknown as VM;
		});
		const booting = h.session.guest();
		const stopping = h.session.shutdown();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(h.timeline).not.toContain("close");

		release();
		await Promise.all([booting, stopping]);
		expect(h.timeline.filter((entry) => entry === "close")).toHaveLength(1);
		expect(h.session.snapshot().guest).toBeUndefined();
		expect(h.statuses().at(-1)).toEqual([undefined, "muted"]);
	});
	describe("rebuild", () => {
		it("closes the running Guest, builds the image again, boots the new Guest, and returns it", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.guest();
			const imagePath = readyImage(h.session).imagePath;
			vi.mocked(buildAssets).mockImplementationOnce(async (config, options) => {
				process.stderr.write("Rebuilt on request\n");
				return writeImageAssets(options.outputDir, config, { buildId: REBUILT_ID, mark: "rebuilt" });
			});

			const rebuilt = await h.session.rebuild();

			expect(h.created).toHaveLength(2);
			expect(h.created[0].close).toHaveBeenCalledTimes(1);
			// The old Guest is closed before the image is replaced and the new VM is created.
			const closedAt = h.timeline.indexOf("close");
			expect(h.timeline.indexOf("createVm:pi project", closedAt)).toBeGreaterThan(closedAt);
			expect(h.created[1].close).not.toHaveBeenCalled();
			expect(h.session.snapshot().guest).toBe(rebuilt);
			expect(h.session.snapshot().imageOutcome).toMatchObject({
				status: "ready",
				image: { status: "rebuilt", buildId: REBUILT_ID },
			});
			expect(readyImage(h.session).imagePath).toBe(imagePath);
			expect(await readFile(path.join(imagePath, "rootfs.ext4"), "utf8")).toContain("rebuilt");
			expect(buildAssets).toHaveBeenCalledTimes(2);
			expect(h.notices().map(([text]) => text)).toContainEqual(
				expect.stringContaining("Gondolin: rebuilding an image with git."),
			);
			// The old Guest stops before the build starts, and the new one is announced like any boot.
			const lines = h.statuses().map(([text]) => text);
			const at = (line: string) => lines.lastIndexOf(line);
			expect(lines.at(-1)).toBe("Gondolin: test-vm (/workspace)");
			expect(at("Gondolin: stopping")).toBeLessThan(at("Gondolin: starting /workspace"));
			expect(at("Gondolin: starting /workspace")).toBeLessThan(
				at("Gondolin: building image for [git]: Rebuilt on request"),
			);
		});

		it("builds the plan's current packages, declared after the running Guest booted", async () => {
			const h = harnessFor();
			await h.session.guest();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.rebuild();
			expect(buildAssets).toHaveBeenCalledTimes(1);
			expect(h.session.snapshot().imageOutcome).toMatchObject({ status: "ready", image: { status: "built" } });
		});

		it.each([
			["Gondolin's default image", plan()],
			["a selected image", plan({ image: { source: "image", image: "/host/java-dev-image" } })],
		])("refuses with %s declared, before touching the Guest or waiting for anything", async (_name, declared) => {
			const h = harnessFor();
			h.setPlan(declared);
			await h.session.guest();
			const before = h.session.snapshot().guest;
			const statusesBefore = h.statuses().length;
			const waitForIdle = vi.fn(async () => {});
			await expect(h.session.rebuild(waitForIdle)).rejects.toBeInstanceOf(NothingToRebuildError);
			await expect(h.session.rebuild(waitForIdle)).rejects.toThrow("does not declare provision.packages");
			expect(waitForIdle).not.toHaveBeenCalled();
			expect(h.created[0].close).not.toHaveBeenCalled();
			expect(h.session.snapshot().guest).toBe(before);
			expect(h.statuses()).toHaveLength(statusesBefore);
			expect(buildAssets).not.toHaveBeenCalled();
		});

		it("waits for the agent to go idle, after a boot in flight has finished", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			const create = h.createVm.getMockImplementation()!;
			let release!: () => void;
			const creating = new Promise<void>((resolve) => {
				release = resolve;
			});
			h.createVm.mockImplementationOnce(async (options) => {
				await creating;
				return create(options);
			});
			const booting = h.session.guest();
			const waitForIdle = vi.fn(async () => {});
			const rebuilding = h.session.rebuild(waitForIdle);
			await until(() => h.createVm.mock.calls.length === 1);
			// The first VM is still being created: the agent is not asked to go idle yet.
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(waitForIdle).not.toHaveBeenCalled();
			expect(h.timeline).not.toContain("close");

			release();
			const [first, rebuilt] = await Promise.all([booting, rebuilding]);
			expect(waitForIdle).toHaveBeenCalledTimes(1);
			expect(rebuilt).not.toBe(first);
			expect(h.created[0].close).toHaveBeenCalledTimes(1);
			expect(h.session.snapshot().guest).toBe(rebuilt);
		});

		it("guest() waits for a rebuild and returns the Guest it boots, booting nothing itself", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.guest();
			const create = h.createVm.getMockImplementation()!;
			let release!: () => void;
			const creating = new Promise<void>((resolve) => {
				release = resolve;
			});
			h.createVm.mockImplementationOnce(async (options) => {
				await creating;
				return create(options);
			});
			const rebuilding = h.session.rebuild();
			await until(() => h.createVm.mock.calls.length === 2);

			let arrived = false;
			const waiting = h.session.guest().then((guest) => {
				arrived = true;
				return guest;
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(arrived).toBe(false);
			expect(h.session.snapshot().guest).toBeUndefined();

			release();
			const [rebuilt, waited] = await Promise.all([rebuilding, waiting]);
			expect(waited).toBe(rebuilt);
			expect(h.createVm).toHaveBeenCalledTimes(2);
		});

		it("joins a rebuild that is already running instead of building again", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.guest();
			let release!: () => void;
			const building = new Promise<void>((resolve) => {
				release = resolve;
			});
			vi.mocked(buildAssets).mockImplementationOnce(async (config, options) => {
				await building;
				return writeImageAssets(options.outputDir, config);
			});
			const first = h.session.rebuild();
			await until(() => vi.mocked(buildAssets).mock.calls.length === 2);
			const second = h.session.rebuild();
			release();

			const [a, b] = await Promise.all([first, second]);
			expect(a).toBe(b);
			expect(buildAssets).toHaveBeenCalledTimes(2);
			expect(h.created).toHaveLength(2);
		});

		it("a failed rebuild leaves no Guest, keeps the build's log, and the next guest() boots the still-cached image", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.guest();
			const imagePath = readyImage(h.session).imagePath;
			vi.mocked(buildAssets).mockImplementationOnce(async () => {
				throw new Error("Missing required command: mke2fs (install e2fsprogs)");
			});

			await expect(h.session.rebuild()).rejects.toThrow(
				"Could not build the Gondolin image for packages [git]: Missing required command: mke2fs (install e2fsprogs)",
			);
			expect(h.created[0].close).toHaveBeenCalledTimes(1);
			const { guest, imageOutcome } = h.session.snapshot();
			expect(guest).toBeUndefined();
			expect(imageOutcome).toMatchObject({ status: "failed", logPath: expect.stringMatching(/\.log$/) });
			expect(h.statuses().at(-1)).toEqual(["Gondolin: startup failed", "error"]);

			await h.session.guest();
			expect(h.session.snapshot().imageOutcome).toMatchObject({ status: "ready", image: { status: "reused" } });
			expect(readyImage(h.session).imagePath).toBe(imagePath);
			expect(buildAssets).toHaveBeenCalledTimes(2);
		});

		it("shutdown during a rebuild closes the Guest the rebuild boots", async () => {
			const h = harnessFor();
			h.setPlan(provision);
			h.setGuest({ installedDb: apkInstalledDb("bash", "git") });
			await h.session.guest();
			const create = h.createVm.getMockImplementation()!;
			let release!: () => void;
			const creating = new Promise<void>((resolve) => {
				release = resolve;
			});
			h.createVm.mockImplementationOnce(async (options) => {
				await creating;
				return create(options);
			});
			const rebuilding = h.session.rebuild();
			await until(() => h.createVm.mock.calls.length === 2);
			const stopping = h.session.shutdown();
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(h.timeline.filter((entry) => entry === "close")).toHaveLength(1);

			release();
			await Promise.all([rebuilding, stopping]);
			expect(h.timeline.filter((entry) => entry === "close")).toHaveLength(2);
			expect(h.session.snapshot().guest).toBeUndefined();
			expect(h.statuses().at(-1)).toEqual([undefined, "muted"]);
		});
	});
});
