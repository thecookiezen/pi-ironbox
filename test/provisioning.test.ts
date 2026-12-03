// Verify the prepared image without Gondolin's real builder: a fake stands in for buildAssets/verifyAssets and
// writes verifiable assets, so selecting from the cache, building, confirming in a booted guest, eviction,
// locking, and failure handling run against the real filesystem. Only the stderr capture is exercised with a
// stand-in that prints to it, as Gondolin does.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type Architecture,
	type BuildConfig,
	type BuildOptions,
	type BuildResult,
	verifyAssets as realVerifyAssets,
	validateBuildConfig,
} from "@earendil-works/gondolin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildLogPath,
	captureBuildOutput,
	detectProvisionTarget,
	ImageBuildError,
	type ImageOutcome,
	type ImageSelection,
	type PreparedImage,
	type PrepareImageOptions,
	type ProvisionedGuest,
	ProvisionedPackagesMissingError,
	readBuildLog,
	selectImage,
} from "../src/provisioning.ts";
import { apkInstalledDb, fakeBuilder, writeImageAssets } from "./image-fixture.ts";

const BUILD_ID = "9ec8f6c5-bd1f-5ac8-9bc2-2efd531c2359";
const REBUILT_ID = "f59d9a69-1f62-57e0-a392-6800d3dd021d";
// Node's process.arch as Gondolin names it.
const HOST_ARCH: Architecture = process.arch === "arm64" ? "aarch64" : "x86_64";

const provision = (...packages: string[]): ImageSelection => ({ source: "provision", packages });

/** A booted guest whose /lib/apk/db/installed lists exactly `packages`. */
const guestWith = (...packages: string[]): ProvisionedGuest => ({ readFile: async () => apkInstalledDb(...packages) });

/** Selects a prepared image and confirms it in a guest that has every package: the image the selection settled on. */
async function prepared(packages: string[], options: PrepareImageOptions): Promise<PreparedImage> {
	const toBoot = await selectImage(provision(...packages), options);
	if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");
	const outcome = await toBoot.confirm(guestWith(...packages));
	if (outcome.status !== "ready") throw new Error(`Expected a confirmed image, not ${outcome.status}`);
	return outcome.image;
}

describe("prepared image", () => {
	let cacheDir: string;
	let builder: ReturnType<typeof fakeBuilder>;

	beforeEach(async () => {
		cacheDir = await mkdtemp(path.join(tmpdir(), "pi-ironbox-images-"));
		builder = fakeBuilder();
	});

	afterEach(async () => {
		await rm(cacheDir, { recursive: true, force: true });
	});

	it("is built from Gondolin's default configuration plus the declared packages, published verified, and offered to boot", async () => {
		const toBoot = await selectImage(provision("git", "openjdk21"), { cacheDir, builder });

		expect(toBoot.prepared).toBe(true);
		if (!toBoot.prepared) return;
		expect(toBoot.imagePath).toMatch(new RegExp(`^${cacheDir}/images/[0-9a-f]{64}$`));
		// The published directory is a complete, checksum-valid image.
		expect(realVerifyAssets(toBoot.imagePath)).toBe(true);
		const outcome = await toBoot.confirm(guestWith("git", "openjdk21"));
		expect(outcome).toMatchObject({
			status: "ready",
			image: { imagePath: toBoot.imagePath, status: "built", packages: ["git", "openjdk21"], buildId: BUILD_ID },
		});

		// Gondolin is asked to build for this host with its documented defaults kept and the packages added.
		expect(builder.buildAssets).toHaveBeenCalledTimes(1);
		const [config, options] = builder.buildAssets.mock.calls[0];
		expect(config.arch).toBe(HOST_ARCH);
		expect(config.distro).toBe("alpine");
		expect(config.alpine?.rootfsPackages).toEqual(
			expect.arrayContaining(["linux-virt", "bash", "nodejs", "e2fsprogs-extra", "git", "openjdk21"]),
		);
		// Gondolin accepts the configuration as is.
		expect(validateBuildConfig(config)).toBe(true);
		// Nothing from the host or beyond package names reaches the image.
		expect(config).not.toHaveProperty("env");
		expect(config).not.toHaveProperty("postBuild");
		expect(config).not.toHaveProperty("oci");
		// The build runs elsewhere; the cache only ever receives the finished image.
		expect(options.outputDir).not.toBe(toBoot.imagePath);
		expect(await readdir(path.join(cacheDir, "staging"))).toEqual([]);
		expect(await readFile(path.join(toBoot.imagePath, "rootfs.ext4"), "utf8")).toBe(
			"rootfs.ext4: linux-virt rng-tools bash ca-certificates ca-certificates-bundle curl e2fsprogs e2fsprogs-extra nodejs npm uv python3 openssh git openjdk21",
		);
	});

	it("is neither built nor confirmed for Gondolin's default image or a selected one", async () => {
		await expect(selectImage({ source: "default" }, { cacheDir, builder })).resolves.toEqual({
			prepared: false,
			imagePath: undefined,
		});
		await expect(
			selectImage({ source: "image", image: "/host/java-dev-image" }, { cacheDir, builder }),
		).resolves.toEqual({ prepared: false, imagePath: "/host/java-dev-image" });
		expect(builder.buildAssets).not.toHaveBeenCalled();
	});

	it("is reused from the cache on a later selection instead of built again", async () => {
		const first = await prepared(["git", "openjdk21"], { cacheDir, builder });
		const later = await prepared(["openjdk21", "git", "git"], { cacheDir, builder });
		expect(later).toEqual({ ...first, status: "reused" });
		expect(builder.buildAssets).toHaveBeenCalledTimes(1);
	});

	it("is built separately when the packages, the architecture, or the Gondolin version change", async () => {
		const options = { cacheDir, builder };
		const target = detectProvisionTarget();
		const git = await prepared(["git"], options);
		// Stating the detected target explicitly still names the same image.
		expect((await prepared(["git"], { ...options, target })).status).toBe("reused");

		const withJava = await prepared(["git", "openjdk21"], options);
		const otherArch: Architecture = target.arch === "x86_64" ? "aarch64" : "x86_64";
		const crossBuilt = await prepared(["git"], { ...options, target: { ...target, arch: otherArch } });
		const newerGondolin = await prepared(["git"], { ...options, target: { ...target, gondolinVersion: "v99.0.0" } });

		expect(new Set([git.cacheKey, withJava.cacheKey, crossBuilt.cacheKey, newerGondolin.cacheKey]).size).toBe(4);
		expect(builder.buildAssets.mock.calls.at(-2)?.[0].arch).toBe(otherArch);
		// Each version stays available; nothing is replaced or rebuilt in place.
		expect((await readdir(path.join(cacheDir, "images"))).sort()).toEqual(
			[git, withJava, crossBuilt, newerGondolin].map((image) => image.cacheKey).sort(),
		);
	});

	it("fails a build with the cause and the log, and publishes nothing", async () => {
		builder.buildAssets.mockImplementationOnce(async (_config, _options, onLine) => {
			onLine("Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main");
			throw new Error("Missing required command: mke2fs (install e2fsprogs)");
		});
		const failure = await selectImage(provision("git"), { cacheDir, builder }).then(
			() => undefined,
			(error: ImageBuildError) => error,
		);
		// What Gondolin reported before failing stays readable through the error.
		expect(failure).toBeInstanceOf(ImageBuildError);
		expect(failure?.logPath).toMatch(new RegExp(`^${cacheDir}/logs/[0-9a-f]{64}\\.log$`));
		expect(await readFile(failure?.logPath ?? "", "utf8")).toBe(
			"Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main\n",
		);
		expect(failure?.message).toBe(
			[
				"Could not build the Gondolin image for packages [git]: Missing required command: mke2fs (install e2fsprogs)",
				"Last log lines:",
				"  Downloading https://dl-cdn.alpinelinux.org/alpine/v3.23/main",
				`Build log: ${failure?.logPath}`,
			].join("\n"),
		);
		// No image, no partial build: the next startup starts from scratch.
		expect(await readdir(path.join(cacheDir, "images"), { recursive: true }).catch(() => [])).toEqual([]);
		expect(await readdir(path.join(cacheDir, "staging")).catch(() => [])).toEqual([]);
		expect(await readdir(path.join(cacheDir, "logs"))).toEqual([`${path.basename(failure?.logPath ?? "")}`]);
		// The failure is not cached: the same inputs build again once the cause is fixed.
		expect((await prepared(["git"], { cacheDir, builder })).status).toBe("built");
	});

	it("is not published when the built assets do not match their manifest checksums", async () => {
		builder.verifyAssets.mockReturnValueOnce(false);
		await expect(selectImage(provision("git"), { cacheDir, builder })).rejects.toThrow(
			"Could not build the Gondolin image for packages [git]: Gondolin built the image, but its assets do not match the manifest checksums",
		);
		expect(await readdir(path.join(cacheDir, "images"), { recursive: true }).catch(() => [])).toEqual([]);
		expect(await readdir(path.join(cacheDir, "staging")).catch(() => [])).toEqual([]);
	});

	it("keeps the builder's lines as the log and reports each one as it completes", async () => {
		const lines = ["Installing rootfs packages: git", "Creating rootfs ext4 image..."];
		builder.buildAssets.mockImplementationOnce(async (config, options, onLine) => {
			for (const line of lines) onLine(line);
			return writeImageAssets(options.outputDir, config);
		});
		const onProgress = vi.fn();
		const image = await prepared(["git"], { cacheDir, builder, onProgress });
		expect(await readFile(image.logPath, "utf8")).toBe(`${lines.join("\n")}\n`);
		expect(onProgress.mock.calls.map(([line]) => line)).toEqual(lines);
	});

	it("hands a build's stderr over as complete lines, flushes a trailing partial line, and restores stderr", async () => {
		// Pi draws its interface on the terminal, so the stand-in's raw output must not reach it.
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const lines: string[] = [];
			const captured = captureBuildOutput(async () => {
				process.stderr.write("Installing rootfs packages: git\n");
				process.stderr.write(Buffer.from("Creating rootfs ext4"));
				// A line is handed over as soon as it is complete, not once the build ends.
				expect(lines).toEqual(["Installing rootfs packages: git"]);
				process.stderr.write(" image...\n");
				process.stderr.write("Build complete!");
				return { manifest: { buildId: BUILD_ID } } as BuildResult;
			});
			const result = await captured({} as BuildConfig, {} as BuildOptions, (line) => lines.push(line));
			expect(result.manifest.buildId).toBe(BUILD_ID);
			expect(lines).toEqual(["Installing rootfs packages: git", "Creating rootfs ext4 image...", "Build complete!"]);
			// The build's output stayed out of the terminal, and stderr is Pi's again afterwards.
			expect(stderr).not.toHaveBeenCalled();
			expect(process.stderr.write).toBe(stderr);
			process.stderr.write("after the build\n");
			expect(stderr).toHaveBeenCalledTimes(1);
		} finally {
			stderr.mockRestore();
		}
	});

	it("is built again on request, replacing the cached one", async () => {
		const first = await prepared(["git"], { cacheDir, builder });
		builder.buildAssets.mockImplementationOnce((config, options) =>
			writeImageAssets(options.outputDir, config, { buildId: REBUILT_ID, mark: "rebuilt" }),
		);
		const rebuilt = await prepared(["git"], { cacheDir, builder, force: true });
		expect(rebuilt).toEqual({ ...first, status: "rebuilt", buildId: REBUILT_ID, builtAt: expect.any(String) });
		expect(rebuilt.builtAt >= first.builtAt).toBe(true);
		expect(await readFile(path.join(rebuilt.imagePath, "rootfs.ext4"), "utf8")).toBe(
			"rootfs.ext4: linux-virt rng-tools bash ca-certificates ca-certificates-bundle curl e2fsprogs e2fsprogs-extra nodejs npm uv python3 openssh git rebuilt",
		);
		expect(realVerifyAssets(rebuilt.imagePath)).toBe(true);
		expect(builder.buildAssets).toHaveBeenCalledTimes(2);
		// The old image is gone, and so is everything the rebuild staged.
		expect(await readdir(path.join(cacheDir, "images"))).toEqual([first.cacheKey]);
		expect(await readdir(path.join(cacheDir, "staging"))).toEqual([]);
	});

	it("is built once when sessions select it at the same time: the others wait and reuse the first build", async () => {
		const build = builder.buildAssets.getMockImplementation()!;
		let finishBuild!: () => void;
		const building = new Promise<void>((resolve) => {
			finishBuild = resolve;
		});
		let started!: () => void;
		const hasStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		builder.buildAssets.mockImplementationOnce(async (config, options, onLine) => {
			started();
			await building;
			return build(config, options, onLine);
		});
		const onLocked = vi.fn();
		// Whichever session takes the lock builds, so the others start only once it holds the lock: the build is
		// theirs to wait for. Fails fast if the build never gets going instead of waiting for a start that cannot come.
		const first = prepared(["git"], { cacheDir, builder });
		await Promise.race([hasStarted, first]);
		const waiting = [prepared(["git"], { cacheDir, builder, onLocked }), prepared(["git"], { cacheDir, builder })];
		finishBuild();

		expect((await Promise.all([first, ...waiting])).map((image) => image.status)).toEqual([
			"built",
			"reused",
			"reused",
		]);
		expect(builder.buildAssets).toHaveBeenCalledTimes(1);
		// The wait is announced once, with the holder's process.
		expect(onLocked).toHaveBeenCalledTimes(1);
		expect(onLocked).toHaveBeenCalledWith({ pid: process.pid });
		expect(await readdir(path.join(cacheDir, "locks"))).toEqual([]);
	});

	it.each([JSON.stringify({ pid: 2 ** 31 - 1, startedAt: "2025-11-29T10:00:00.000Z" }), "not json", ""])(
		"takes over a lock left behind by a process that is gone: %j",
		async (lock) => {
			const first = await prepared(["git"], { cacheDir, builder });
			await rm(first.imagePath, { recursive: true });
			await mkdir(path.join(cacheDir, "locks"), { recursive: true });
			const lockPath = path.join(cacheDir, "locks", `${first.cacheKey}.lock`);
			await writeFile(lockPath, lock);

			const taken = await prepared(["git"], { cacheDir, builder });
			expect(taken).toEqual({ ...first, status: "built", builtAt: expect.any(String) });
			expect(await readdir(path.join(cacheDir, "locks"))).toEqual([]);
		},
	);

	it("gives up on a lock that a live process keeps, naming the holder and the lock file", async () => {
		const first = await prepared(["git"], { cacheDir, builder });
		await rm(first.imagePath, { recursive: true });
		await mkdir(path.join(cacheDir, "locks"), { recursive: true });
		const lockPath = path.join(cacheDir, "locks", `${first.cacheKey}.lock`);
		const holder = { pid: process.pid, startedAt: "2025-11-29T10:00:00.000Z" };
		await writeFile(lockPath, JSON.stringify(holder));

		const stuck = selectImage(provision("git"), { cacheDir, builder, lockWaitMs: 50 });
		await expect(stuck).rejects.toThrow(
			`Another process (pid ${process.pid}) has been building the Gondolin image for packages [git] since 2025-11-29T10:00:00.000Z`,
		);
		await expect(stuck).rejects.toThrow(`remove ${lockPath}`);
		expect(builder.buildAssets).toHaveBeenCalledTimes(1);
		// The lock stays with its holder; nothing was built or published in the meantime.
		expect(JSON.parse(await readFile(lockPath, "utf8"))).toEqual(holder);
		expect(await readdir(path.join(cacheDir, "images"))).toEqual([]);
	});

	it("removes what a crashed build left staged for this image, and only for this image", async () => {
		const first = await prepared(["git"], { cacheDir, builder });
		await rm(first.imagePath, { recursive: true });
		const staging = path.join(cacheDir, "staging");
		const abandoned = [`${first.cacheKey}.1-abandoned`, `${first.cacheKey}.2-abandoned.replaced`];
		for (const entry of [...abandoned, "another-key.3-mid-build"]) {
			await mkdir(path.join(staging, entry), { recursive: true });
		}

		expect((await prepared(["git"], { cacheDir, builder })).status).toBe("built");
		expect(await readdir(staging)).toEqual(["another-key.3-mid-build"]);
	});

	it("is rebuilt when a cached one lost assets, instead of handed out", async () => {
		const first = await prepared(["git"], { cacheDir, builder });
		await rm(path.join(first.imagePath, "rootfs.ext4"));

		const repaired = await prepared(["git"], { cacheDir, builder });
		expect(repaired).toEqual({ ...first, status: "rebuilt", builtAt: expect.any(String) });
		expect(realVerifyAssets(repaired.imagePath)).toBe(true);
	});

	it("is evicted when the booted guest lacks a declared package, and the outcome names the packages", async () => {
		const toBoot = await selectImage(provision("git", "jq"), { cacheDir, builder });
		if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");

		const outcome = await toBoot.confirm(guestWith("git"));

		expect(outcome.status).toBe("missing");
		if (outcome.status !== "missing") return;
		expect(outcome.missing).toEqual(["jq"]);
		expect(outcome.image.imagePath).toBe(toBoot.imagePath);
		// The error ends the boot with what the image lacks.
		expect(outcome.error).toBeInstanceOf(ProvisionedPackagesMissingError);
		expect(outcome.error.message).toBe(
			'The prepared image does not contain "jq". Gondolin\'s builder skips packages it cannot resolve; check the names at https://pkgs.alpinelinux.org/packages',
		);
		// Gone from the cache, so that it is never booted again; its build log stays for /gondolin image logs.
		expect(await readdir(path.join(cacheDir, "images"))).toEqual([]);
		const logPath = path.join(cacheDir, "logs", `${path.basename(toBoot.imagePath)}.log`);
		expect(buildLogPath(outcome)).toBe(logPath);
		expect(await readBuildLog(outcome)).toContain("Build complete!");
	});

	it("is built again on the next selection after an eviction", async () => {
		const toBoot = await selectImage(provision("git"), { cacheDir, builder });
		if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");
		expect((await toBoot.confirm(guestWith())).status).toBe("missing");

		expect((await prepared(["git"], { cacheDir, builder })).status).toBe("built");
		expect(builder.buildAssets).toHaveBeenCalledTimes(2);
	});

	it("is kept when the guest's package database cannot be read: nothing is known to be missing", async () => {
		const toBoot = await selectImage(provision("git"), { cacheDir, builder });
		if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");
		const unreadable: ProvisionedGuest = {
			readFile: async () => {
				throw new Error("ENOENT: '/lib/apk/db/installed'");
			},
		};

		await expect(toBoot.confirm(unreadable)).rejects.toThrow(
			"Could not read the guest's package database to check for [git]: ENOENT: '/lib/apk/db/installed'",
		);
		expect(await readdir(path.join(cacheDir, "images"))).toHaveLength(1);
	});

	it("is confirmed without asking the guest when no packages are declared", async () => {
		const toBoot = await selectImage(provision(), { cacheDir, builder });
		if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");
		const readFile = vi.fn(async () => apkInstalledDb());

		await expect(toBoot.confirm({ readFile })).resolves.toMatchObject({ status: "ready" });
		expect(readFile).not.toHaveBeenCalled();
	});
});

describe("build log", () => {
	let cacheDir: string;
	let builder: ReturnType<typeof fakeBuilder>;

	beforeEach(async () => {
		cacheDir = await mkdtemp(path.join(tmpdir(), "pi-ironbox-images-"));
		builder = fakeBuilder();
	});

	afterEach(async () => {
		await rm(cacheDir, { recursive: true, force: true });
	});

	/** The outcome of a prepared image confirmed in a guest that has every package. */
	async function confirmed(packages: string[]): Promise<ImageOutcome> {
		const toBoot = await selectImage(provision(...packages), { cacheDir, builder });
		if (!toBoot.prepared) throw new Error("Expected a prepared image to boot");
		return toBoot.confirm(guestWith(...packages));
	}

	it("names the log behind each outcome: the build's, also once the image was evicted", async () => {
		const ready = await confirmed(["git"]);
		if (ready.status !== "ready") throw new Error("Expected a confirmed image");
		const logPath = path.join(cacheDir, "logs", `${path.basename(ready.image.imagePath)}.log`);
		expect(buildLogPath(ready)).toBe(logPath);
		expect(
			buildLogPath({
				status: "missing",
				image: ready.image,
				missing: ["git"],
				error: new ProvisionedPackagesMissingError(["git"]),
			}),
		).toBe(logPath);
		expect(
			buildLogPath({
				status: "failed",
				logPath: "/elsewhere.log",
				error: new ImageBuildError("boom", "/elsewhere.log"),
			}),
		).toBe("/elsewhere.log");
	});

	it("reads the last lines of the log behind an outcome", async () => {
		const outcome = await confirmed(["git"]);
		expect(await readBuildLog(outcome, 2)).toEqual(["Creating rootfs ext4 image...", "Build complete!"]);
	});

	it("reads nothing once the log is gone, as for an image another machine built", async () => {
		const outcome = await confirmed(["git"]);
		if (outcome.status !== "ready") throw new Error("Expected a confirmed image");
		await rm(outcome.image.logPath);
		expect(await readBuildLog(outcome)).toBeUndefined();
	});

	it("reads the log of a failed build, the last 30 lines by default", async () => {
		const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
		builder.buildAssets.mockImplementationOnce(async (_config, _options, onLine) => {
			for (const line of lines) onLine(line);
			throw new Error("Missing required command: mke2fs (install e2fsprogs)");
		});
		const failure = await selectImage(provision("git"), { cacheDir, builder }).then(
			() => undefined,
			(error: ImageBuildError) => error,
		);
		if (!failure) throw new Error("Expected the build to fail");

		const log = await readBuildLog({ status: "failed", logPath: failure.logPath, error: failure });
		expect(log).toEqual(lines.slice(10));
	});
});
