// Mount real OverlayFS overlays with the guest initialization commands. This needs permission to mount
// filesystems, so it only runs for a root Linux process with PI_IRONBOX_MOUNT_TESTS=1 set, for example
// inside a Gondolin guest or a privileged container. Everything else is covered by the VM-free tests.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadGondolinMounts, OVERLAY_LOWER_ROOT, OVERLAY_STATE_ROOT, type OverlayPlan } from "../src/mounts.ts";
import { initializeOverlays, type OverlayExecResult, type OverlayGuest } from "../src/overlays.ts";
import { expectedOverlayScenario, overlayScenarioCommand, parseOverlayScenario } from "./overlay-scenario.ts";

/** Whether this process may mount OverlayFS here; checked once so the suite can be skipped up front. */
function canMountOverlays(): boolean {
	if (process.env.PI_IRONBOX_MOUNT_TESTS !== "1" || process.platform !== "linux" || process.getuid?.() !== 0) {
		return false;
	}
	spawnSync("/sbin/modprobe", ["overlay"]);
	return readFileSync("/proc/filesystems", "utf8")
		.split("\n")
		.some((line) => /\boverlay\b/.test(line));
}

/** Mount points as the kernel reports them; the paths used here contain no characters it escapes. */
function mountPoints(): string[] {
	const mounts = spawnSync("/bin/cat", ["/proc/mounts"], { encoding: "utf8" }).stdout ?? "";
	return mounts
		.split("\n")
		.map((line) => line.split(" ")[1])
		.filter((mountPoint): mountPoint is string => !!mountPoint);
}

const testHome = path.posix.join("/root", `pi-ironbox-overlay-test-${process.pid}`);
const belongsHere = (mountPoint: string) =>
	mountPoint === testHome ||
	mountPoint.startsWith(`${testHome}/`) ||
	mountPoint.startsWith(`${OVERLAY_LOWER_ROOT}/`) ||
	mountPoint.startsWith(`${OVERLAY_STATE_ROOT}/`);

/** Runs the guest surface in the current namespace, the way `vm.exec` and `vm.fs` run it in the guest. */
const localGuest = {
	exec(command: string[]): Promise<OverlayExecResult> {
		const result = spawnSync(command[0], command.slice(1), { encoding: "utf8" });
		return Promise.resolve({ exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
	},
	fs: {
		listDir: (dirPath: string) => readdir(dirPath),
		mkdir: (dirPath: string, options?: { recursive?: boolean }) => mkdir(dirPath, options),
		readFile: (filePath: string, options: { encoding: BufferEncoding }) => readFile(filePath, options),
	},
} as OverlayGuest;

describe.runIf(canMountOverlays())("overlay mounts (real OverlayFS)", () => {
	let root: string;
	let workspace: string;
	let configPath: string;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-mount-"));
		workspace = path.join(root, "project");
		configPath = path.join(root, "gondolin.json");
		await mkdir(workspace);
		await mkdir(OVERLAY_LOWER_ROOT, { recursive: true });
		await mkdir(OVERLAY_STATE_ROOT, { recursive: true });
		await mkdir(testHome, { recursive: true });
	});

	afterEach(async () => {
		// Unmount deepest first, whatever a test mounted, so nothing leaks into the next test.
		const mounted = mountPoints().filter(belongsHere).sort().reverse();
		for (const mountPoint of mounted) expect(spawnSync("/bin/umount", [mountPoint]).status).toBe(0);
		expect(mountPoints().some(belongsHere)).toBe(false);
		await rm(testHome, { recursive: true, force: true });
		// The internal roots live below Ironbox-owned parents, which disappear with a real VM's root disk.
		for (const directory of [OVERLAY_LOWER_ROOT, OVERLAY_STATE_ROOT]) {
			await rm(path.posix.dirname(directory), { recursive: true, force: true });
		}
		await rm(root, { recursive: true, force: true });
	});

	async function repository(name: string): Promise<string> {
		const directory = path.join(root, ".m2", name);
		await mkdir(path.join(directory, "org", "example"), { recursive: true });
		await writeFile(path.join(directory, "org", "example", "lib.jar"), "artifact");
		await writeFile(path.join(directory, "README.md"), "lower layer\n");
		// A private sibling of the lower layer that must not become visible through the overlay.
		await writeFile(path.join(root, ".m2", "settings.xml"), "<servers>credentials</servers>");
		return directory;
	}

	/** Loads the plan for one overlay and exposes its lower layers read-only, like Gondolin's VFS does. */
	async function planOverlay(name: string, guestPath: string, lowerPaths: string[]): Promise<OverlayPlan> {
		await writeFile(configPath, JSON.stringify({ overlays: [{ name, lowerPaths, guestPath }] }));
		const plan = (await loadGondolinMounts(workspace, configPath)).overlays[0];
		for (const layer of plan.lowerLayers) {
			await mkdir(layer.mountPath, { recursive: true });
			expect(spawnSync("/bin/mount", ["--bind", layer.hostPath, layer.mountPath]).status).toBe(0);
			expect(spawnSync("/bin/mount", ["-o", "remount,bind,ro", layer.mountPath]).status).toBe(0);
		}
		return plan;
	}

	const contents = async (directory: string) => (await readdir(directory)).sort();
	const isMountPoint = (mountPoint: string) => mountPoints().includes(mountPoint);

	it("serves host files, keeps every change guest-local, and leaves the host untouched", async () => {
		const hostRepository = await repository("repository");
		const guestPath = path.posix.join(testHome, "m2", "repository");
		const plan = await planOverlay("maven-cache", guestPath, [hostRepository]);
		await initializeOverlays(localGuest, [plan]);
		expect(isMountPoint(guestPath)).toBe(true);

		// Host files are readable through the merged view, from the shell as well as through file APIs.
		const library = path.posix.join(guestPath, "org", "example", "lib.jar");
		expect(await readFile(library, "utf8")).toBe("artifact");
		expect(await localGuest.exec(["/bin/cat", library])).toMatchObject({ exitCode: 0, stdout: "artifact" });

		// New files, modifications, deletions, and renames only touch the guest upper layer.
		await writeFile(path.posix.join(guestPath, "NEW.txt"), "guest-only");
		await writeFile(library, "modified");
		const moved = path.posix.join(guestPath, "README-moved.md");
		expect(spawnSync("/bin/mv", [path.posix.join(guestPath, "README.md"), moved]).status).toBe(0);
		expect(spawnSync("/bin/rm", [library]).status).toBe(0);

		expect(await readFile(path.posix.join(guestPath, "NEW.txt"), "utf8")).toBe("guest-only");
		expect(await readFile(moved, "utf8")).toBe("lower layer\n");
		await expect(access(library)).rejects.toMatchObject({ code: "ENOENT" });
		// Deleted and renamed lower entries leave whiteouts in the upper layer.
		expect(await contents(plan.upperDir)).toEqual(["NEW.txt", "README-moved.md", "README.md", "org"]);
		expect(await contents(plan.workDir)).toEqual(["work"]);

		// The host directory is unchanged and its internal mount stays read-only.
		expect(await contents(hostRepository)).toEqual(["README.md", "org"]);
		expect(await readFile(path.join(hostRepository, "org", "example", "lib.jar"), "utf8")).toBe("artifact");
		await expect(writeFile(path.join(plan.lowerLayers[0].mountPath, "NEW.txt"), "x")).rejects.toMatchObject({
			code: "EROFS",
		});

		// Mounting only the repository does not expose its private sibling settings.xml.
		await expect(access(path.join(path.posix.dirname(guestPath), "settings.xml"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("shows shell commands and file APIs the same merged view", async () => {
		const hostRepository = await repository("repository");
		const guestPath = path.posix.join(testHome, "m2", "repository");
		const plan = await planOverlay("maven-cache", guestPath, [hostRepository]);
		await initializeOverlays(localGuest, [plan]);
		await writeFile(path.posix.join(guestPath, "NEW.txt"), "guest-only");

		const shell = await localGuest.exec(["/bin/sh", "-lc", overlayScenarioCommand(guestPath)]);
		expect(shell.exitCode).toBe(0);
		expect(parseOverlayScenario(shell.stdout)).toEqual(expectedOverlayScenario);

		// File APIs agree with what the shell printed, and the host directory behind the lower layer is untouched.
		expect(await contents(guestPath)).toEqual(["NEW.txt", "README-moved.md", "org"]);
		expect(await readFile(path.posix.join(guestPath, "README-moved.md"), "utf8")).toBe("lower layer\nappended\n");
		await expect(access(path.posix.join(guestPath, "org", "example", "lib.jar"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(await contents(hostRepository)).toEqual(["README.md", "org"]);
		expect(await readFile(path.join(hostRepository, "README.md"), "utf8")).toBe("lower layer\n");
	});
	it("orders lower layers so that the first one wins", async () => {
		const first = await repository("first");
		const second = await repository("second");
		await writeFile(path.join(second, "only-second.txt"), "from the second layer");
		await writeFile(path.join(first, "only-first.txt"), "from the first layer");
		const guestPath = path.posix.join(testHome, "layered");
		const plan = await planOverlay("layered", guestPath, [first, second]);
		await initializeOverlays(localGuest, [plan]);

		expect(await contents(guestPath)).toEqual(["README.md", "only-first.txt", "only-second.txt", "org"]);
		expect(await readFile(path.posix.join(guestPath, "only-first.txt"), "utf8")).toBe("from the first layer");
		expect(await readFile(path.posix.join(guestPath, "only-second.txt"), "utf8")).toBe("from the second layer");
	});

	it("discards guest changes once the overlay is unmounted", async () => {
		const hostRepository = await repository("repository");
		const guestPath = path.posix.join(testHome, "m2", "repository");
		const plan = await planOverlay("maven-cache", guestPath, [hostRepository]);
		await initializeOverlays(localGuest, [plan]);
		await writeFile(path.posix.join(guestPath, "NEW.txt"), "guest-only");

		// Shutdown or /reload tears the mounts down, and the ephemeral root disk goes away with them.
		expect(spawnSync("/bin/umount", [guestPath]).status).toBe(0);
		await rm(plan.upperDir, { recursive: true, force: true });
		await rm(plan.workDir, { recursive: true, force: true });
		expect(isMountPoint(guestPath)).toBe(false);
		expect(await contents(guestPath)).toEqual([]);

		// The next session starts from the pristine host view again.
		await initializeOverlays(localGuest, [plan]);
		expect(await contents(guestPath)).toEqual(["README.md", "org"]);
	});

	it("refuses to mount over a non-empty target", async () => {
		const hostRepository = await repository("repository");
		const guestPath = path.posix.join(testHome, "occupied");
		const plan = await planOverlay("occupied", guestPath, [hostRepository]);
		await mkdir(guestPath, { recursive: true });
		await writeFile(path.posix.join(guestPath, "existing.txt"), "guest file");

		await expect(initializeOverlays(localGuest, [plan])).rejects.toThrow(
			`Overlay "occupied": refusing to mount over a non-empty target: ${guestPath}`,
		);
		expect(isMountPoint(guestPath)).toBe(false);
		expect(await readFile(path.posix.join(guestPath, "existing.txt"), "utf8")).toBe("guest file");
	});

	it("accepts an existing empty target and reports a target that is a file", async () => {
		const hostRepository = await repository("repository");
		const empty = path.posix.join(testHome, "empty");
		await mkdir(empty, { recursive: true });
		const emptyPlan = await planOverlay("empty", empty, [hostRepository]);
		await initializeOverlays(localGuest, [emptyPlan]);
		expect(await contents(empty)).toEqual(["README.md", "org"]);

		const file = path.posix.join(testHome, "file");
		await writeFile(file, "not a directory");
		const filePlan = await planOverlay("file", file, [hostRepository]);
		await expect(initializeOverlays(localGuest, [filePlan])).rejects.toThrow(
			'Overlay "file": could not create the overlay directories',
		);
		expect(isMountPoint(file)).toBe(false);
	});
});
