// Drive the Guest's files through the GuestIo seam with a recording fake: the path rule, each of Pi's operations
// as the guest serves them, and find/grep — without Pi, a VM, or a host directory.

import { describe, expect, it } from "vitest";
import { openGuest } from "../src/guest.ts";
import type { GondolinMounts, OverlayPlan } from "../src/mounts.ts";
import { type RecordingGuestOptions, recordingGuest } from "./guest-fixture.ts";

const WORKSPACE = "/host/project";
const PARENT = "/host";
const REFERENCE = "/host/reference docs";
const OVERLAY = "/root/.m2/repository";

const plan = (overrides: Partial<GondolinMounts> = {}): GondolinMounts => ({
	mounts: {},
	readOnlyPaths: [],
	rootfsSize: "8G",
	overlays: [],
	image: { source: "default" },
	keepVmAlive: false,
	...overrides,
});

const overlayPlan = (guestPath = OVERLAY): OverlayPlan => ({
	name: "maven-cache",
	lowerLayers: [{ hostPath: "/host/.m2/repository", mountPath: "/run/pi-ironbox/lower/maven-cache/0" }],
	guestPath,
	upperDir: "/var/lib/pi-ironbox/overlays/maven-cache/upper",
	workDir: "/var/lib/pi-ironbox/overlays/maven-cache/work",
});

/** Opens a Guest over a recording guest: the paths a parent read-only mount makes it the trickiest. */
async function guest(options: RecordingGuestOptions = {}, overrides: Partial<GondolinMounts> = {}) {
	const recorded = recordingGuest(options);
	const opened = await openGuest(recorded.io, plan(overrides), WORKSPACE);
	// The shell probe belongs to opening the Guest; the timeline is what its files did afterwards.
	recorded.timeline.length = 0;
	return { ...recorded, guest: opened, files: opened.files, bash: opened.bash };
}

const text = (result: { content: Array<{ type: string; text?: string }> }) => {
	const block = result.content[0];
	if (block.type !== "text" || block.text === undefined) throw new Error("Expected text output");
	return block.text;
};

const TREE = {
	"/workspace/src/app.ts": "project source\nsecond line",
	"/workspace/src/second.ts": "second",
	"/workspace/other/other.ts": "nothing here",
	"/workspace/README.md": "Project Source\n",
	"/workspace/.git/config": "",
	"/workspace/node_modules/m/index.js": "",
};

describe("guest path rule", () => {
	it.each([
		["", "/workspace"],
		["  ", "/workspace"],
		[".", "/workspace"],
		["src", "/workspace/src"],
		["./src/app.ts", "/workspace/src/app.ts"],
		["src/../README.md", "/workspace/README.md"],
		["/workspace/src", "/workspace/src"],
		[`${REFERENCE}/notes.txt`, `${REFERENCE}/notes.txt`],
		[`${OVERLAY}/org/example/lib.jar`, `${OVERLAY}/org/example/lib.jar`],
		["/opt/tool/bin", "/opt/tool/bin"],
		[`@${REFERENCE}/notes.txt`, `${REFERENCE}/notes.txt`],
	])("maps %j to %s", async (input, expected) => {
		const { files, timeline } = await guest({}, { readOnlyPaths: [REFERENCE], overlays: [overlayPlan()] });
		// The path need not exist: the rule is about where the guest is asked to look.
		await files.read.access(input).catch(() => {});
		expect(timeline).toEqual([`fs:access ${expected}`]);
	});

	it("aliases the host workspace to /workspace while no read-only mount covers it", async () => {
		const { files, timeline } = await guest({ files: { "/workspace/src/app.ts": "" } });
		await files.read.access("/host/project/src/app.ts");
		await files.write.writeFile("/host/project/out.txt", "written");
		expect(timeline).toEqual(["fs:access /workspace/src/app.ts", "fs:writeFile /workspace/out.txt"]);
	});

	it("keeps a host workspace path on a parent read-only mount, leaving writes to /workspace and relative paths", async () => {
		const { files, timeline } = await guest({ files: { "/host/project/src/app.ts": "" } }, { readOnlyPaths: [PARENT] });
		await files.read.access("/host/project/src/app.ts");
		await files.write.writeFile("/host/project/src/app.ts", "blocked on the mount");
		await files.write.writeFile("src/app.ts", "workspace update");
		await files.write.writeFile("/workspace/src/app.ts", "workspace update");
		expect(timeline).toEqual([
			"fs:access /host/project/src/app.ts",
			"fs:writeFile /host/project/src/app.ts",
			"fs:writeFile /workspace/src/app.ts",
			"fs:writeFile /workspace/src/app.ts",
		]);
	});

	it("keeps an overlay target that resembles a host path out of the workspace alias", async () => {
		const target = `${WORKSPACE}/.guest-cache`;
		const { files, timeline } = await guest(
			{ files: { [`${target}/artifact.txt`]: "from the overlay" } },
			{ overlays: [overlayPlan(target)] },
		);
		expect((await files.read.readFile(`${target}/artifact.txt`)).toString()).toBe("from the overlay");
		expect(text(await files.find({ pattern: "*.txt", path: target }))).toBe(`${target}/artifact.txt`);
		// Nothing under the target is rewritten to /workspace/.guest-cache.
		expect(timeline).not.toContainEqual(expect.stringContaining("/workspace/.guest-cache"));
	});
});

describe("guest shell", () => {
	it("is /bin/bash when the guest has it and BusyBox sh otherwise", async () => {
		expect((await guest()).guest.shell).toBe("/bin/bash");
		expect((await guest({ bash: false })).guest.shell).toBe("/bin/sh");
	});

	it("starts in writable /workspace for the host workspace as working directory, even under a parent mount", async () => {
		const { bash, execs } = await guest({}, { readOnlyPaths: [PARENT, REFERENCE] });
		await bash.exec("pwd", WORKSPACE, { onData: () => {} });
		await bash.exec("ls", "/workspace", { onData: () => {} });
		await bash.exec("cat notes.txt", REFERENCE, { onData: () => {} });
		expect(execs.map((call) => call.cwd)).toEqual(["/workspace", "/workspace", REFERENCE]);
		expect(execs[0]).toEqual({
			command: ["/bin/bash", "-lc", "pwd"],
			cwd: "/workspace",
			env: { TMPDIR: "/tmp" },
		});
	});

	it("replaces the host TMPDIR, keeps every other variable, and drops undefined ones", async () => {
		const { bash, execs } = await guest();
		await bash.exec("true", "/workspace", {
			onData: () => {},
			env: { TMPDIR: "/host-only/temporary", GONDOLIN_TEST_ENV: "preserved", UNSET: undefined },
		});
		await bash.exec("true", "/workspace", { onData: () => {} });
		expect(execs.map((call) => call.env)).toEqual([
			{ TMPDIR: "/tmp", GONDOLIN_TEST_ENV: "preserved" },
			{ TMPDIR: "/tmp" },
		]);
	});

	it("streams output as it arrives and reports the exit code", async () => {
		const { bash } = await guest({
			exec: (command) =>
				command[2] === "make" ? { exitCode: 2, stdout: "compiling\n", stderr: "warning: x\n" } : undefined,
		});
		const output: Buffer[] = [];
		const { exitCode } = await bash.exec("make", "/workspace", { onData: (data) => output.push(data) });
		expect(exitCode).toBe(2);
		expect(Buffer.concat(output).toString()).toBe("compiling\nwarning: x\n");
	});

	it("maps cancellation, before the command and during it, to aborted", async () => {
		const { bash } = await guest({ exec: () => ({ hang: true }) });
		await expect(bash.exec("sleep 1", "/workspace", { onData: () => {}, signal: AbortSignal.abort() })).rejects.toThrow(
			"aborted",
		);
		const controller = new AbortController();
		const running = bash.exec("sleep 1", "/workspace", { onData: () => {}, signal: controller.signal });
		setTimeout(() => controller.abort(), 10);
		await expect(running).rejects.toThrow("aborted");
	});

	it("reports a timeout with its seconds", async () => {
		const { bash } = await guest({ exec: () => ({ hang: true }) });
		await expect(bash.exec("sleep 10", "/workspace", { onData: () => {}, timeout: 0.02 })).rejects.toThrow(
			"timeout:0.02",
		);
	});

	it("passes a command that cannot start on to Pi", async () => {
		const { bash } = await guest({ exec: () => new Error("guest daemon unreachable") });
		await expect(bash.exec("true", "/workspace", { onData: () => {} })).rejects.toThrow("guest daemon unreachable");
	});
});

describe("guest file operations", () => {
	it("reads text as a buffer and recognizes images by extension", async () => {
		const { files } = await guest({ files: { "/workspace/app.ts": "source", "/workspace/logo.PNG": "not really" } });
		expect(await files.read.readFile("app.ts")).toEqual(Buffer.from("source"));
		expect(await files.read.detectImageMimeType?.("logo.PNG")).toBe("image/png");
		expect(await files.read.detectImageMimeType?.("/workspace/app.ts")).toBeNull();
		await expect(files.read.access("/workspace/missing")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("writes through write and edit, resolving both the same way", async () => {
		const { files, disk, timeline } = await guest({ files: { "/workspace/app.ts": "before" } });
		await files.write.mkdir("src");
		await files.write.writeFile("src/new.ts", "created");
		expect(await files.edit.readFile("/workspace/src/new.ts")).toEqual(Buffer.from("created"));
		await files.edit.writeFile("src/new.ts", "edited");
		await files.edit.access("/workspace/src/new.ts");
		expect(disk.get("/workspace/src/new.ts")).toBe("edited");
		expect(timeline).toContain("fs:mkdir /workspace/src");
	});

	it("lists through ls", async () => {
		const { files } = await guest({
			files: { "/workspace/src/a.ts": "", "/workspace/src/b.ts": "", "/workspace/README.md": "" },
		});
		expect(await files.ls.exists("src")).toBe(true);
		expect(await files.ls.exists("nope")).toBe(false);
		expect((await files.ls.stat("/workspace/src")).isDirectory()).toBe(true);
		expect((await files.ls.stat("README.md")).isDirectory()).toBe(false);
		expect(await files.ls.readdir("/workspace/src")).toEqual(["a.ts", "b.ts"]);
	});
});

describe("guest find", () => {
	it("searches /workspace by default and returns absolute guest paths that read accepts", async () => {
		const { files } = await guest({ files: TREE });
		const result = await files.find({ pattern: "*.ts" });
		expect(result.content).toEqual([
			{ type: "text", text: "/workspace/other/other.ts\n/workspace/src/app.ts\n/workspace/src/second.ts" },
		]);
		expect(result.details).toBeUndefined();
		expect((await files.read.readFile(text(result).split("\n")[1])).toString()).toBe("project source\nsecond line");
	});

	it.each([
		[undefined, "/workspace", "/workspace/other/other.ts\n/workspace/src/app.ts\n/workspace/src/second.ts"],
		["src", "/workspace/src", "/workspace/src/app.ts\n/workspace/src/second.ts"],
		["/workspace/src", "/workspace/src", "/workspace/src/app.ts\n/workspace/src/second.ts"],
		[WORKSPACE, "/workspace", "/workspace/other/other.ts\n/workspace/src/app.ts\n/workspace/src/second.ts"],
	])("searches %j from %s", async (searchPath, root, expected) => {
		const { files, timeline } = await guest({ files: TREE });
		const result = await files.find({ pattern: "*.ts", path: searchPath });
		expect(timeline[0]).toBe(`fs:stat ${root}`);
		expect(text(result)).toBe(expected);
	});

	it("searches a read-only mount and an overlay target by their guest paths", async () => {
		const { files, timeline } = await guest(
			{
				files: {
					...TREE,
					[`${REFERENCE}/nested/notes.txt`]: "reference content",
					[`${OVERLAY}/org/example/lib.jar`]: "artifact",
				},
			},
			{ readOnlyPaths: [REFERENCE], overlays: [overlayPlan()] },
		);
		expect(text(await files.find({ pattern: "*.txt", path: REFERENCE }))).toBe(`${REFERENCE}/nested/notes.txt`);
		expect(text(await files.find({ pattern: "*.jar", path: OVERLAY }))).toBe(`${OVERLAY}/org/example/lib.jar`);
		expect(timeline).not.toContainEqual(expect.stringContaining("/run/pi-ironbox"));
		expect(timeline).not.toContain("fs:stat /host/.m2/repository");
	});

	it("matches a pattern with slashes against the path below the search root and one without against the file name", async () => {
		const { files } = await guest({ files: TREE });
		expect(text(await files.find({ pattern: "./src/*.ts" }))).toBe("/workspace/src/app.ts\n/workspace/src/second.ts");
		expect(text(await files.find({ pattern: "src/*.ts", path: "/workspace/src" }))).toBe(
			"No files found matching pattern",
		);
	});

	it("finds a single file as its own root", async () => {
		const { files } = await guest({ files: TREE });
		expect(text(await files.find({ pattern: "*", path: "/workspace/README.md" }))).toBe("/workspace/README.md");
	});

	it("reports the limit only when more matches exist and clamps limits below one", async () => {
		const { files } = await guest({ files: TREE });
		expect((await files.find({ pattern: "src/*.ts", limit: 2 })).details).toBeUndefined();
		const limited = await files.find({ pattern: "src/*.ts", limit: 1 });
		expect(text(limited)).toBe("/workspace/src/app.ts\n\n[1 results limit reached]");
		expect(limited.details).toMatchObject({ resultLimitReached: 1 });
		expect((await files.find({ pattern: "src/*.ts", limit: 0 })).details).toMatchObject({ resultLimitReached: 1 });
	});

	it("keeps the byte limit for long results", async () => {
		const many = Object.fromEntries(
			Array.from({ length: 240 }, (_, index) => [`/${String(index).padStart(3, "0")}-${"x".repeat(235)}.txt`, "data"]),
		);
		const { files } = await guest({ files: many });
		const result = await files.find({ pattern: "*.txt", path: "/" });
		expect(result.details).toMatchObject({ truncation: { truncated: true, truncatedBy: "bytes" } });
		expect(text(result)).toContain("50.0KB limit reached");
	});

	it("rejects a search root that does not exist and honours cancellation before walking", async () => {
		const { files } = await guest({ files: TREE });
		await expect(files.find({ pattern: "*", path: "/unmounted" })).rejects.toMatchObject({ code: "ENOENT" });
		await expect(files.find({ pattern: "*" }, AbortSignal.abort())).rejects.toThrow("Operation aborted");
	});
});

describe("guest grep", () => {
	it("searches /workspace by default and prints paths relative to a directory root", async () => {
		const { files } = await guest({ files: TREE });
		const result = await files.grep({ pattern: "project source" });
		expect(result.content).toEqual([{ type: "text", text: "src/app.ts:1: project source" }]);
		expect(result.details).toBeUndefined();
	});

	it("prints the file name for a file root", async () => {
		const { files } = await guest({ files: TREE });
		expect(text(await files.grep({ pattern: "second", path: "/workspace/src/app.ts" }))).toBe("app.ts:2: second line");
	});

	it("matches case-insensitively, literally, by glob, and with context lines", async () => {
		const { files } = await guest({ files: TREE });
		expect(text(await files.grep({ pattern: "PROJECT SOURCE", ignoreCase: true }))).toBe(
			"README.md:1: Project Source\nsrc/app.ts:1: project source",
		);
		expect(text(await files.grep({ pattern: "source", ignoreCase: true, glob: "*.md" }))).toBe(
			"README.md:1: Project Source",
		);
		expect(text(await files.grep({ pattern: "source", literal: true }))).toBe("src/app.ts:1: project source");
		expect(text(await files.grep({ pattern: "project", context: 1 }))).toBe(
			"src/app.ts:1: project source\nsrc/app.ts-2- second line",
		);
	});

	it("reports the match limit only when it stopped there and truncates long lines", async () => {
		const { files } = await guest({ files: { ...TREE, "/workspace/long.txt": `${"x".repeat(2000)} needle` } });
		const limited = await files.grep({ pattern: "source", ignoreCase: true, limit: 1 });
		expect(text(limited)).toBe("README.md:1: Project Source\n\n[1 matches limit reached]");
		expect(limited.details).toMatchObject({ matchLimitReached: 1 });
		expect((await files.grep({ pattern: "source", ignoreCase: true, limit: 5 })).details).toBeUndefined();
		const truncated = await files.grep({ pattern: "needle" });
		expect(text(truncated)).toContain("long.txt:1: x");
		expect(text(truncated)).toContain("\n\n[long lines truncated]");
		expect(truncated.details).toMatchObject({ linesTruncated: true });
	});

	it("says so when nothing matches, skips unreadable files, and honours cancellation", async () => {
		const { files } = await guest({ files: TREE, unreadable: ["/workspace/README.md"] });
		const none = await files.grep({ pattern: "nothing matches this" });
		expect(none.content).toEqual([{ type: "text", text: "No matches found" }]);
		expect(none.details).toBeUndefined();
		expect(text(await files.grep({ pattern: "source", ignoreCase: true }))).toBe("src/app.ts:1: project source");
		await expect(files.grep({ pattern: "source" }, AbortSignal.abort())).rejects.toThrow("Operation aborted");
	});

	it("searches an overlay target by its guest path, printing paths relative to it", async () => {
		const { files } = await guest(
			{ files: { [`${OVERLAY}/org/example/lib.jar`]: "artifact" } },
			{ overlays: [overlayPlan()] },
		);
		expect(text(await files.grep({ pattern: "artifact", path: OVERLAY }))).toBe("org/example/lib.jar:1: artifact");
	});
});

describe("guest", () => {
	it("describes itself: the VM's id, the shell, and the plan it was opened with", async () => {
		const withPlan = plan({ readOnlyPaths: [REFERENCE], rootfsSize: "16G" });
		const opened = await openGuest(recordingGuest().io, withPlan, WORKSPACE);
		expect(opened).toMatchObject({ id: "test-vm", shell: "/bin/bash", plan: withPlan });
		// The shell is the Guest's, beside its executable, not one of its file operations.
		expect(Object.keys(opened).sort()).toEqual(["bash", "files", "id", "plan", "shell"]);
		expect(Object.keys(opened.files).sort()).toEqual(["edit", "find", "grep", "ls", "read", "write"]);
	});
});
