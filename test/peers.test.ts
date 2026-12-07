// The VM that Pi processes keep for each other, over real files: one registry entry and one election per
// workspace and plan in a temporary directory, with Gondolin's session registry and attach IPC faked at the two
// functions the production wiring injects. Who boots, who joins, what a joiner may reach, and what happens when
// an owner leaves are decided here. The Pi wiring around it is kept-vm.test.ts.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VM } from "@earendil-works/gondolin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GUEST_WORKSPACE, loadGondolinMounts, OVERLAY_LOWER_ROOT } from "../src/mounts.ts";
import { createPeers } from "../src/peers.ts";
import { writeImageAssets } from "./image-fixture.ts";
import {
	type AcquiredVm,
	type AcquireVmRequest,
	type FakeVm,
	failureOf,
	fakeSessions,
	outcomeOf,
	settles,
	until,
} from "./peers-fixture.ts";

const TARGET = "/root/.m2/repository";
const LOWER_MOUNT = `${OVERLAY_LOWER_ROOT}/maven-cache/0`;
/** A process id that cannot exist, as the image lock's tests use one for a holder that died. */
const DEAD_PID = 2 ** 31 - 1;
const PIPED: Parameters<AcquiredVm["exec"]>[1] = { stdout: "pipe", stderr: "pipe" };

describe("a VM kept alive for other Pi processes", () => {
	let root: string;
	let configPath: string;
	let workspace: string;
	let reference: string;
	let repository: string;
	/** Where the registry and its election locks live. */
	let registryDir: string;
	let sessions: ReturnType<typeof fakeSessions>;

	beforeEach(async () => {
		root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-peers-"));
		configPath = path.join(root, "gondolin.json");
		workspace = path.join(root, "project");
		reference = path.join(root, "reference");
		repository = path.join(root, ".m2", "repository");
		registryDir = path.join(root, "registry");
		await mkdir(workspace);
		await mkdir(reference);
		await mkdir(path.join(repository, "org", "example"), { recursive: true });
		await writeFile(path.join(workspace, "notes.txt"), "project data");
		await writeFile(path.join(reference, "notes.txt"), "reference data");
		await writeFile(path.join(repository, "notes.txt"), "lower layer\n");
		await writeFile(path.join(repository, "org", "example", "lib.jar"), "artifact");
		await writeConfig({ readOnlyPaths: [reference], overlays: [overlay()] });
		sessions = fakeSessions();
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	/** A Pi process: its own view of the registry, over the injected Gondolin functions. */
	const peers = () => createPeers({ registryDir, gondolin: sessions.gondolin });
	/** What a process asks with: its workspace, and the configuration as it loads the configuration itself. */
	const request = async (workspacePath = workspace): Promise<AcquireVmRequest> => ({
		workspacePath,
		plan: await loadGondolinMounts(workspacePath, configPath),
	});
	/** A boot that produces `vm`. */
	const boots = (vm: FakeVm) => vi.fn(async () => vm.vm as VM);

	/**
	 * The registry's entries, read as the JSON their files hold. An entry names its owner's process in `pid`, as
	 * the image lock names its holder, so that one left behind by a process that died can be told from a live one.
	 */
	async function entries(): Promise<Array<Record<string, unknown>>> {
		const files = await readdir(registryDir).catch(() => [] as string[]);
		return Promise.all(
			files.map(
				async (file) => JSON.parse(await readFile(path.join(registryDir, file), "utf8")) as Record<string, unknown>,
			),
		);
	}

	/** Rewrites the one entry so that it names a process that cannot exist: its owner has died. */
	async function killOwner(): Promise<void> {
		const files = await readdir(registryDir);
		expect(files).toHaveLength(1);
		const file = path.join(registryDir, files[0]);
		const entry = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		await writeFile(file, JSON.stringify({ ...entry, pid: DEAD_PID }));
	}

	/** An owner that booted a VM, and a joiner that took it, as two processes. */
	async function ownerAndJoiner() {
		const owner = sessions.vm("owner-vm");
		const bootOwner = boots(owner);
		const ownerProcess = peers();
		const ownerHandle = await ownerProcess.acquire(await request(), bootOwner);
		const joinerVm = sessions.vm("joiner-vm");
		const bootJoiner = boots(joinerVm);
		const joinerProcess = peers();
		const joiner = await joinerProcess.acquire(await request(), bootJoiner);
		expect(bootJoiner).not.toHaveBeenCalled();
		return { owner, bootOwner, ownerProcess, ownerHandle, joinerVm, bootJoiner, joinerProcess, joiner };
	}

	/** Reads everything a command prints, both streams as the bash tool shows them, and what it exited with. */
	async function run(vm: AcquiredVm, command: string[], options: Parameters<AcquiredVm["exec"]>[1] = PIPED) {
		const proc = vm.exec(command, options);
		let output = "";
		for await (const chunk of proc.output()) output += chunk.data.toString();
		return { output, exitCode: (await proc).exitCode };
	}

	/** The configuration every process starts from. */
	function overlay() {
		return { name: "maven-cache", lowerPaths: [repository], guestPath: TARGET };
	}

	async function writeConfig(config: object): Promise<void> {
		await writeFile(configPath, JSON.stringify(config));
	}

	it("boots a VM itself when no process keeps one for the workspace and plan, and records itself as the owner", async () => {
		const boot = boots(sessions.vm("owner-vm"));
		const handle = await peers().acquire(await request(), boot);
		expect(boot).toHaveBeenCalledTimes(1);
		expect(handle).toMatchObject({ id: "owner-vm", lost: expect.any(Promise) });
		// Its own VM: nothing goes through another process's session.
		expect(sessions.gondolin.connectToSession).not.toHaveBeenCalled();
		expect(await entries()).toEqual([expect.objectContaining({ pid: process.pid })]);
	});

	it("joins the VM a live owner keeps for the same workspace and plan instead of booting one", async () => {
		const owner = sessions.vm("owner-vm");
		await peers().acquire(await request(), boots(owner));
		const boot = boots(sessions.vm("joiner-vm"));
		// The plan is loaded again, as every Pi process loads it: provider instances are no identity.
		const handle = await peers().acquire(await request(), boot);
		expect(boot).not.toHaveBeenCalled();
		expect(handle.id).toBe("owner-vm");
		expect(sessions.gondolin.findSession).toHaveBeenCalledWith("owner-vm");
		expect(sessions.gondolin.connectToSession).toHaveBeenCalledWith(owner.entry.socketPath, expect.anything());
		expect(owner.guest.timeline).not.toContain("close");
	});

	describe("a joiner's VM", () => {
		it("runs shell commands in the owner's VM over its Gondolin session, as the attach protocol defines them", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = () => ({ exitCode: 3, stdout: "hello\n", stderr: "warning\n" });
			const { output, exitCode } = await run(joiner, ["/bin/bash", "-lc", "cat notes.txt"], {
				cwd: GUEST_WORKSPACE,
				env: { LANG: "C", TMPDIR: "/tmp" },
				...PIPED,
			});
			// Both streams reach the tool, which shows them together.
			expect(output).toBe("hello\nwarning\n");
			expect(exitCode).toBe(3);
			const [sent] = owner.session.execs;
			expect(sent).toMatchObject({ type: "exec", cmd: "/bin/bash", argv: ["-lc", "cat notes.txt"], cwd: "/workspace" });
			expect(sent.env).toEqual(expect.arrayContaining(["LANG=C", "TMPDIR=/tmp"]));
			expect(Number.isInteger(sent.id) && sent.id >= 0 && sent.id <= 0xffffffff).toBe(true);
		});

		it("keeps concurrent commands apart by their request ids", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = (request) => ({ exitCode: 0, stdout: `${request.argv?.at(-1)} done\n` });
			expect(await Promise.all([run(joiner, ["/bin/cat", "first"]), run(joiner, ["/bin/cat", "second"])])).toEqual([
				{ output: "first done\n", exitCode: 0 },
				{ output: "second done\n", exitCode: 0 },
			]);
			const [first, second] = owner.session.execs;
			expect(first.id).not.toBe(second.id);
		});

		it("keeps output coming that exceeds the credit window the guest grants a command", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			const output = "x".repeat(1024 * 1024);
			owner.session.answer = () => ({ exitCode: 0, stdout: output });
			const proc = joiner.exec(["/bin/cat", "/tmp/big"], PIPED);
			let received = 0;
			for await (const chunk of proc.output()) received += chunk.data.length;
			expect(await proc).toMatchObject({ exitCode: 0 });
			expect(received).toBe(output.length);
		}, 10_000);

		it("completes a command whose output nobody streams past the credit window", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = () => ({ exitCode: 0, stdout: "y".repeat(1024 * 1024) });
			await expect(joiner.exec(["/bin/cat", "/tmp/big"], PIPED)).resolves.toMatchObject({ exitCode: 0 });
		}, 10_000);

		it("fails the command with the session's error when the owner's VM refuses it", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = () => ({ error: { code: "queue_full", message: "no available internal request ids" } });
			const outcome = await outcomeOf(joiner.exec(["/bin/true"], PIPED));
			expect(outcome).toBeInstanceOf(Error);
			expect(String(outcome)).toContain("no available internal request ids");
		});

		it("fails a command in flight and reports the VM lost when the owner's session closes", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = () => ({ hang: true });
			const outcome = outcomeOf(joiner.exec(["/bin/sleep", "100"], PIPED));
			await until(() => owner.session.execs.length === 1);
			sessions.close("owner-vm");
			expect(await outcome).toBeInstanceOf(Error);
			await settles(joiner.lost);
			// Nothing reaches the owner's VM anymore.
			expect(await failureOf(() => joiner.exec(["/bin/true"], PIPED))).toBeInstanceOf(Error);
			expect(await failureOf(() => joiner.fs.access("/etc/alpine-release"))).toBeInstanceOf(Error);
		});

		it("stops a command that is aborted", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = () => ({ hang: true });
			const controller = new AbortController();
			const outcome = outcomeOf(joiner.exec(["/bin/sleep", "100"], { ...PIPED, signal: controller.signal }));
			await until(() => owner.session.execs.length === 1);
			controller.abort();
			expect(await outcome).toBeInstanceOf(Error);
		});

		it("serves the configured mounts from the host, as the owner's VM does, without asking the owner's VM", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			// The workspace is writable and reaches the host project.
			expect(await joiner.fs.readFile("/workspace/notes.txt", { encoding: "utf8" })).toBe("project data");
			await joiner.fs.writeFile("/workspace/out.txt", "written by the joiner", { encoding: "utf8" });
			await joiner.fs.mkdir("/workspace/dir/nested", { recursive: true });
			expect(await readFile(path.join(workspace, "out.txt"), "utf8")).toBe("written by the joiner");
			expect((await stat(path.join(workspace, "dir", "nested"))).isDirectory()).toBe(true);
			expect((await joiner.fs.stat("/workspace/dir")).isDirectory()).toBe(true);
			expect([...(await joiner.fs.listDir("/workspace"))].sort()).toEqual(["dir", "notes.txt", "out.txt"]);
			await joiner.fs.access("/workspace/notes.txt");
			await expect(joiner.fs.access("/workspace/missing.txt")).rejects.toThrow();
			// A read-only mount stays read-only: the host is not changed through the joiner either.
			expect(await joiner.fs.readFile(`${reference}/notes.txt`, { encoding: "utf8" })).toBe("reference data");
			await expect(joiner.fs.writeFile(`${reference}/notes.txt`, "changed", { encoding: "utf8" })).rejects.toThrow();
			await expect(joiner.fs.mkdir(`${reference}/new`, { recursive: true })).rejects.toThrow();
			expect(await readFile(path.join(reference, "notes.txt"), "utf8")).toBe("reference data");
			// An overlay's lower layer is a mount as well, readable at its internal path.
			expect(await joiner.fs.readFile(`${LOWER_MOUNT}/notes.txt`, { encoding: "utf8" })).toBe("lower layer\n");
			expect(owner.session.execs).toEqual([]);
		});

		it("sends guest paths to the owner's VM as shell commands, keeps them off the host, and fails with the guest", async () => {
			const { owner, joiner } = await ownerAndJoiner();
			owner.session.answer = (request) => ({ exitCode: JSON.stringify(request).includes("/etc/missing") ? 1 : 0 });
			await joiner.fs.access("/etc/alpine-release");
			await expect(joiner.fs.access("/etc/missing")).rejects.toThrow();
			await joiner.fs.writeFile("/tmp/pi-ironbox-joiner.txt", "guest-only", { encoding: "utf8" });
			await joiner.fs.mkdir("/root/pi-ironbox-joiner", { recursive: true });
			await joiner.fs.readFile("/etc/alpine-release", { encoding: "utf8" });
			await joiner.fs.stat("/etc/alpine-release");
			await joiner.fs.listDir("/etc");
			// The overlay's merged view exists in the guest alone, so it goes there too.
			await joiner.fs.access(`${TARGET}/org`);
			// Every operation asked the owner's VM, and none of them touched the host.
			expect(owner.session.execs.length).toBeGreaterThanOrEqual(8);
			expect(existsSync("/tmp/pi-ironbox-joiner.txt")).toBe(false);
			expect(existsSync("/root/pi-ironbox-joiner")).toBe(false);
			// A command the guest fails fails the operation.
			await expect(joiner.fs.readFile("/etc/missing", { encoding: "utf8" })).rejects.toThrow();
			await expect(joiner.fs.stat("/etc/missing")).rejects.toThrow();
			await expect(joiner.fs.listDir("/etc/missing")).rejects.toThrow();
		});
	});

	describe("leaving", () => {
		it("only detaches when a joiner closes the VM; the owner's close closes it and withdraws it", async () => {
			const { owner, ownerHandle, joiner, bootJoiner } = await ownerAndJoiner();
			await joiner.close();
			expect(owner.guest.timeline).not.toContain("close");
			expect(owner.session.attachments).toHaveLength(0);
			// The VM is still there for the next process.
			const third = await peers().acquire(await request(), bootJoiner);
			expect(bootJoiner).not.toHaveBeenCalled();
			expect(third.id).toBe("owner-vm");

			await ownerHandle.close();
			expect(owner.guest.timeline.filter((entry) => entry === "close")).toHaveLength(1);
			expect(await entries()).toEqual([]);
			// With nothing kept, the next process boots its own.
			const next = await peers().acquire(await request(), bootJoiner);
			expect(bootJoiner).toHaveBeenCalledTimes(1);
			expect(next.id).toBe("joiner-vm");
			expect(await entries()).toEqual([expect.objectContaining({ pid: process.pid })]);
		});

		it("boots a new VM and takes the entry over when the process keeping it has died", async () => {
			const owner = sessions.vm("owner-vm");
			await peers().acquire(await request(), boots(owner));
			await killOwner();
			const boot = boots(sessions.vm("next-vm"));
			const handle = await peers().acquire(await request(), boot);
			expect(boot).toHaveBeenCalledTimes(1);
			expect(handle.id).toBe("next-vm");
			expect(await entries()).toEqual([expect.objectContaining({ pid: process.pid })]);
			// The dead owner left its VM behind; it is not this process's to close, and there was nothing to join.
			expect(owner.guest.timeline).not.toContain("close");
			expect(sessions.gondolin.connectToSession).not.toHaveBeenCalled();
		});

		it.each(["closed", "unlisted"] as const)(
			"boots its own VM when the owner's process is alive but its Gondolin session is %s",
			async (state) => {
				await peers().acquire(await request(), boots(sessions.vm("owner-vm")));
				if (state === "closed") sessions.close("owner-vm");
				else sessions.forget("owner-vm");
				const boot = boots(sessions.vm("next-vm"));
				expect((await peers().acquire(await request(), boot)).id).toBe("next-vm");
				expect(boot).toHaveBeenCalledTimes(1);
			},
		);

		it("boots its own VM when a joiner that lost the owner's asks again", async () => {
			const { bootJoiner, joinerProcess, joiner } = await ownerAndJoiner();
			sessions.close("owner-vm");
			await settles(joiner.lost);
			expect((await joinerProcess.acquire(await request(), bootJoiner)).id).toBe("joiner-vm");
			expect(bootJoiner).toHaveBeenCalledTimes(1);
		});

		it.each([
			["readOnlyPaths", () => writeConfig({ overlays: [overlay()] })],
			["overlays", () => writeConfig({ readOnlyPaths: [reference] })],
			["rootfsSize", () => writeConfig({ readOnlyPaths: [reference], overlays: [overlay()], rootfsSize: "16G" })],
			[
				"image",
				async () => {
					const image = path.join(root, "java-dev-image");
					await writeImageAssets(image, { arch: "x86_64", distro: "alpine" });
					await writeConfig({ readOnlyPaths: [reference], overlays: [overlay()], image });
				},
			],
		])("boots its own VM when the plan differs in %s, and leaves the owner's VM to it", async (_part, change) => {
			const first = await request();
			const owner = sessions.vm("owner-vm");
			await peers().acquire(first, boots(owner));
			await change();
			const boot = boots(sessions.vm("other-vm"));
			expect((await peers().acquire(await request(), boot)).id).toBe("other-vm");
			expect(boot).toHaveBeenCalledTimes(1);
			expect(owner.guest.timeline).not.toContain("close");
			// Each plan has its owner: a process still on the first one joins the first VM.
			expect((await peers().acquire(first, boots(sessions.vm("late-vm")))).id).toBe("owner-vm");
			expect(await entries()).toHaveLength(2);
		});

		it("boots its own VM in another workspace, and leaves the owner's VM to it", async () => {
			const owner = sessions.vm("owner-vm");
			await peers().acquire(await request(), boots(owner));
			const other = path.join(root, "other-project");
			await mkdir(other);
			const boot = boots(sessions.vm("other-vm"));
			expect((await peers().acquire(await request(other), boot)).id).toBe("other-vm");
			expect(boot).toHaveBeenCalledTimes(1);
			expect(owner.guest.timeline).not.toContain("close");
		});

		it("lets one of two processes starting at once boot; the other joins once that VM is up", async () => {
			const first = sessions.vm("first-vm");
			const second = sessions.vm("second-vm");
			let up!: () => void;
			const firstIsUp = new Promise<void>((resolve) => {
				up = resolve;
			});
			const bootFirst = vi.fn(async () => {
				await firstIsUp;
				return first.vm as VM;
			});
			const bootSecond = boots(second);
			const bootsStarted = () => bootFirst.mock.calls.length + bootSecond.mock.calls.length;
			const a = peers().acquire(await request(), bootFirst);
			const b = peers().acquire(await request(), bootSecond);
			await until(() => bootsStarted() === 1);
			// The first VM is still booting when the other process looks for one to join.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(bootsStarted()).toBe(1);
			up();
			const [handleA, handleB] = await Promise.all([a, b]);
			expect(handleA.id).toBe(handleB.id);
			expect(handleA.id).toMatch(/^(first|second)-vm$/);
			expect(bootsStarted()).toBe(1);
		}, 10_000);

		it("announces nothing when the boot fails, so that the next process boots instead of joining a VM that never came up", async () => {
			await expect(
				peers().acquire(await request(), async () => {
					throw new Error("QEMU not found");
				}),
			).rejects.toThrow("QEMU not found");
			expect(await entries()).toEqual([]);
			const boot = boots(sessions.vm("next-vm"));
			expect((await peers().acquire(await request(), boot)).id).toBe("next-vm");
			expect(boot).toHaveBeenCalledTimes(1);
		});
	});
});
