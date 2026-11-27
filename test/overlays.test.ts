// Verify the guest-side OverlayFS initialization commands without starting a VM.

import { describe, expect, it, vi } from "vitest";
import type { OverlayPlan } from "../src/mounts.ts";
import { initializeOverlays } from "../src/overlays.ts";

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

/** Records every guest command and lets a test fail selected ones. */
function fakeGuest(fail?: (command: string[]) => ExecResult | undefined) {
	const commands: string[][] = [];
	const exec = vi.fn((command: string[]) => {
		commands.push(command);
		return Promise.resolve(fail?.(command) ?? { exitCode: 0, stdout: "", stderr: "" });
	});
	return { commands, exec, guest: { exec } };
}

const executables = (commands: string[][]) => commands.map((command) => command[0]);

describe("overlay guest initialization", () => {
	it("runs no guest command when no overlay is configured", async () => {
		const { exec, guest } = fakeGuest();
		await initializeOverlays(guest, []);
		expect(exec).not.toHaveBeenCalled();
	});

	it("checks OverlayFS support, creates the directories, and mounts every overlay in order", async () => {
		const { commands, guest } = fakeGuest();
		await initializeOverlays(guest, [mavenCache, gradleCache]);

		expect(executables(commands)).toEqual([
			"/bin/sh",
			"/bin/sh",
			"/bin/mkdir",
			"/bin/mount",
			"/bin/sh",
			"/bin/mkdir",
			"/bin/mount",
		]);
		expect(commands[0].slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(commands[0][2]).toContain("/sbin/modprobe overlay");
		expect(commands[0][2]).toContain("grep -qw overlay /proc/filesystems");

		expect(commands[1]).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining('/bin/ls -A -- "$target"'),
			"sh",
			"/root/.m2/repository",
		]);
		expect(commands[2]).toEqual(["/bin/mkdir", "-p", mavenCache.upperDir, mavenCache.workDir, "/root/.m2/repository"]);
		expect(commands[3]).toEqual([
			"/bin/mount",
			"-t",
			"overlay",
			"overlay",
			"-o",
			"lowerdir=/run/pi-ironbox/lower/maven-cache/0:/run/pi-ironbox/lower/maven-cache/1,upperdir=/var/lib/pi-ironbox/overlays/maven-cache/upper,workdir=/var/lib/pi-ironbox/overlays/maven-cache/work",
			"--",
			"/root/.m2/repository",
		]);

		expect(commands[4].at(-1)).toBe("/root/.gradle/caches");
		expect(commands[5]).toEqual([
			"/bin/mkdir",
			"-p",
			gradleCache.upperDir,
			gradleCache.workDir,
			"/root/.gradle/caches",
		]);
		expect(commands[6]).toEqual([
			"/bin/mount",
			"-t",
			"overlay",
			"overlay",
			"-o",
			"lowerdir=/run/pi-ironbox/lower/gradle-cache/0,upperdir=/var/lib/pi-ironbox/overlays/gradle-cache/upper,workdir=/var/lib/pi-ironbox/overlays/gradle-cache/work",
			"--",
			"/root/.gradle/caches",
		]);
	});

	it("passes the configured target as an argument instead of interpolating it", async () => {
		const target = "/root/cache; touch /tmp/pwned";
		const { commands, guest } = fakeGuest();
		await initializeOverlays(guest, [{ ...mavenCache, guestPath: target }]);
		const mentions = commands.flatMap((command) =>
			command.map((argument, index) => ({ argument, last: index === command.length - 1 })),
		);
		expect(mentions.length).toBeGreaterThan(0);
		// Every occurrence is the final argument of a command: a positional parameter or the mount point.
		expect(mentions.filter(({ argument }) => argument.includes("touch")).every(({ last }) => last)).toBe(true);
		for (const script of commands.filter((command) => command[0] === "/bin/sh"))
			expect(script[2]).not.toContain("/root/cache");
	});

	it("reports unsupported OverlayFS before touching the guest filesystem", async () => {
		const { commands, guest } = fakeGuest(() => ({ exitCode: 1, stdout: "", stderr: "" }));
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		);
		expect(executables(commands)).toEqual(["/bin/sh"]);
	});

	it("refuses to mount over a non-empty target", async () => {
		const { commands, guest } = fakeGuest((command) =>
			command[0] === "/bin/sh" && command[2].includes("ls -A")
				? { exitCode: 1, stdout: "", stderr: "target already exists and is not empty: /root/.m2/repository" }
				: undefined,
		);
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			'Overlay "maven-cache": refusing to mount over a non-empty target (exit 1): target already exists and is not empty: /root/.m2/repository',
		);
		expect(executables(commands)).toEqual(["/bin/sh", "/bin/sh"]);
	});

	it("reports directory creation failures with the overlay name", async () => {
		const { commands, guest } = fakeGuest((command) =>
			command[0] === "/bin/mkdir"
				? { exitCode: 1, stdout: "", stderr: "mkdir: /root/.m2/repository: File exists" }
				: undefined,
		);
		await expect(initializeOverlays(guest, [mavenCache])).rejects.toThrow(
			'Overlay "maven-cache": could not create the overlay directories (exit 1): mkdir: /root/.m2/repository: File exists',
		);
		expect(executables(commands)).not.toContain("/bin/mount");
	});

	it("reports mount failures and stops before the next overlay", async () => {
		const { commands, guest } = fakeGuest((command) =>
			command[0] === "/bin/mount"
				? { exitCode: 32, stdout: "mount: mounting /root/.m2/repository failed", stderr: "" }
				: undefined,
		);
		await expect(initializeOverlays(guest, [mavenCache, gradleCache])).rejects.toThrow(
			'Overlay "maven-cache": could not mount the overlay at /root/.m2/repository (exit 32): mount: mounting /root/.m2/repository failed',
		);
		expect(commands.filter((command) => command[0] === "/bin/mount")).toHaveLength(1);
	});
});
