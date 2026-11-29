// Verify the guest-side OverlayFS initialization against a simulated guest surface, without starting a VM.

import { describe, expect, it, vi } from "vitest";
import type { OverlayPlan } from "../src/mounts.ts";
import { initializeOverlays, type OverlayGuest } from "../src/overlays.ts";

type ExecResult = { exitCode: number; stdout: string; stderr: string };

const mavenCache: OverlayPlan = {
	name: "maven-cache",
	lowerLayers: [
		{ hostPath: "/home/me/.m2/repository", mountPath: "/run/pi-ironbox/lower/maven-cache/0" },
		{ hostPath: "/opt/shared-repository", mountPath: "/run/pi-ironbox/lower/maven-cache/1" },
	],
	guestPath: "/root/.m2/repository",
	upperDir: "/var/lib/pi-ironbox/overlays/maven-cache/upper",
	workDir: "/var/lib/pi-ironbox/overlays/maven-cache/work",
};

const gradleCache: OverlayPlan = {
	name: "gradle-cache",
	lowerLayers: [{ hostPath: "/home/me/.gradle/caches", mountPath: "/run/pi-ironbox/lower/gradle-cache/0" }],
	guestPath: "/root/.gradle/caches",
	upperDir: "/var/lib/pi-ironbox/overlays/gradle-cache/upper",
	workDir: "/var/lib/pi-ironbox/overlays/gradle-cache/work",
};

/** Records every guest interaction as `exec:<argv>` or `fs:<operation> <path>` and lets a test fail selected ones. */
function fakeGuest(
	options: {
		exec?: (command: string[]) => ExecResult | undefined;
		listDir?: (dirPath: string) => Promise<string[]> | string[];
		readFile?: (filePath: string) => string;
		mkdirError?: Error;
	} = {},
) {
	const timeline: string[] = [];
	const exec = vi.fn((command: string[]) => {
		timeline.push(`exec:${command.join(" ")}`);
		return Promise.resolve(options.exec?.(command) ?? { exitCode: 0, stdout: "", stderr: "" });
	});
	const fs = {
		listDir: vi.fn((dirPath: string) => {
			timeline.push(`fs:listDir ${dirPath}`);
			const entries = options.listDir?.(dirPath);
			if (entries) return Promise.resolve(entries);
			throw new Error(`failed to list guest directory '${dirPath}': No such file or directory`);
		}),
		mkdir: vi.fn((dirPath: string, mkdirOptions?: { recursive?: boolean }) => {
			timeline.push(`fs:mkdir ${dirPath}`);
			expect(mkdirOptions).toEqual({ recursive: true });
			if (options.mkdirError) return Promise.reject(options.mkdirError);
			return Promise.resolve();
		}),
		readFile: vi.fn((filePath: string) => {
			timeline.push(`fs:readFile ${filePath}`);
			if (filePath !== "/proc/filesystems") throw new Error(`unexpected read: ${filePath}`);
			return Promise.resolve(options.readFile?.(filePath) ?? "nodev\toverlay\n");
		}),
	};
	return { timeline, guest: { exec, fs } satisfies OverlayGuest };
}

describe("overlay guest initialization", () => {
	it("touches no guest surface when no overlay is configured", async () => {
		const { timeline, guest } = fakeGuest();
		await initializeOverlays(guest, []);
		expect(timeline).toEqual([]);
	});

	it("checks OverlayFS support, creates the directories, and mounts every overlay in order", async () => {
		const { timeline, guest } = fakeGuest();
		await initializeOverlays(guest, [mavenCache, gradleCache]);

		expect(timeline).toEqual([
			"exec:/sbin/modprobe overlay",
			"fs:readFile /proc/filesystems",
			"fs:listDir /root/.m2/repository",
			`fs:mkdir ${mavenCache.upperDir}`,
			`fs:mkdir ${mavenCache.workDir}`,
			"fs:mkdir /root/.m2/repository",
			"exec:/bin/mount -t overlay overlay -o " +
				"lowerdir=/run/pi-ironbox/lower/maven-cache/0:/run/pi-ironbox/lower/maven-cache/1," +
				"upperdir=/var/lib/pi-ironbox/overlays/maven-cache/upper," +
				"workdir=/var/lib/pi-ironbox/overlays/maven-cache/work -- /root/.m2/repository",
			"fs:listDir /root/.gradle/caches",
			`fs:mkdir ${gradleCache.upperDir}`,
			`fs:mkdir ${gradleCache.workDir}`,
			"fs:mkdir /root/.gradle/caches",
			"exec:/bin/mount -t overlay overlay -o " +
				"lowerdir=/run/pi-ironbox/lower/gradle-cache/0," +
				"upperdir=/var/lib/pi-ironbox/overlays/gradle-cache/upper," +
				"workdir=/var/lib/pi-ironbox/overlays/gradle-cache/work -- /root/.gradle/caches",
		]);
	});

	it("passes every configured path as an argument, never inside a script or option string", async () => {
		const target = "/root/cache; touch /tmp/pwned";
		const { timeline, guest } = fakeGuest();
		await initializeOverlays(guest, [{ ...mavenCache, guestPath: target }]);
		// No shell script is involved: exec calls are plain argv with the target only ever the final argument.
		for (const entry of timeline.filter((line) => line.startsWith("exec:"))) {
			expect(entry).not.toContain("-c ");
		}
		expect(timeline).toContain(`fs:listDir ${target}`);
		expect(timeline).toContain(`fs:mkdir ${target}`);
		const mount = timeline.find((line) => line.startsWith("exec:/bin/mount"));
		expect(mount?.endsWith(`-- ${target}`)).toBe(true);
	});

	it("reports unsupported OverlayFS before touching the guest filesystem", async () => {
		const { timeline, guest } = fakeGuest({ readFile: () => "nodev\text4\n" });
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		);
		expect(timeline).toEqual(["exec:/sbin/modprobe overlay", "fs:readFile /proc/filesystems"]);
	});

	it("mounts anyway when the module loader is missing, as long as the kernel supports OverlayFS", async () => {
		const { timeline, guest } = fakeGuest({
			exec: (command) => {
				if (command[0] === "/sbin/modprobe") throw new Error("modprobe: not found");
				return undefined;
			},
		});
		await initializeOverlays(guest, [mavenCache]);
		expect(timeline).toContain(
			"exec:/bin/mount -t overlay overlay -o " +
				"lowerdir=/run/pi-ironbox/lower/maven-cache/0:/run/pi-ironbox/lower/maven-cache/1," +
				"upperdir=/var/lib/pi-ironbox/overlays/maven-cache/upper," +
				"workdir=/var/lib/pi-ironbox/overlays/maven-cache/work -- /root/.m2/repository",
		);
	});

	it("refuses to mount over a non-empty target", async () => {
		const { timeline, guest } = fakeGuest({ listDir: () => ["org", "settings.xml"] });
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			'Overlay "maven-cache": refusing to mount over a non-empty target: /root/.m2/repository',
		);
		expect(timeline.filter((line) => line.startsWith("exec:/bin/mount"))).toEqual([]);
	});

	it("reports directory creation failures with the overlay name", async () => {
		const { timeline, guest } = fakeGuest({
			mkdirError: new Error("failed to create guest directory '/root/.m2/repository': File exists"),
		});
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			'Overlay "maven-cache": could not create the overlay directories: ' +
				"failed to create guest directory '/root/.m2/repository': File exists",
		);
		expect(timeline.filter((line) => line.startsWith("exec:/bin/mount"))).toEqual([]);
	});

	it("reports mount failures and stops before the next overlay", async () => {
		const { timeline, guest } = fakeGuest({
			exec: (command) =>
				command[0] === "/bin/mount"
					? { exitCode: 32, stdout: "mount: mounting /root/.m2/repository failed", stderr: "" }
					: undefined,
		});
		await expect(initializeOverlays(guest, [mavenCache, gradleCache])).rejects.toThrow(
			'Overlay "maven-cache": could not mount the overlay at /root/.m2/repository (exit 32): ' +
				"mount: mounting /root/.m2/repository failed",
		);
		expect(timeline.filter((line) => line.startsWith("exec:/bin/mount"))).toHaveLength(1);
	});
});
