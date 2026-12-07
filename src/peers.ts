/*
 Pi processes use one Kept VM when gondolin.json says `keepVmAlive`: the first process to need a VM for a
 workspace and plan boots it and keeps it, and a later process joins that VM over Gondolin's session IPC
 instead of booting its own. The VM lives as long as the process that booted it; a joining process only
 detaches from it.

 Who keeps and who joins is decided over real files, so that processes decide it the same way. Every boot
 writes a registry entry of its own, naming the process that booted the VM and the VM's Gondolin session. An
 entry is its owner's alone to withdraw, which it does before the VM goes, so no process ever removes another
 process's entry. A reader believes an entry as far as its owner lives and its session answers; an entry left
 by a process that died is removed by whoever boots for the same plan next, since nobody is left to withdraw it.

 An election lock per workspace and plan leaves one boot at a time: whoever holds it joins the VM a live
 entry names, or boots one and writes the entry. A process attaches while it holds the lock, and an owner
 withdraws its entry before its VM goes, so a process only rarely connects to a VM that is closing. When it
 does, the VM is reported lost at once and that process boots one of its own.
*/

import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { connectToSession, findSession, VM } from "@earendil-works/gondolin";
import type { GuestIo } from "./guest.ts";
import { joinVm } from "./joiner.ts";
import { isAlive, withFileLock } from "./lock.ts";
import type { GondolinMounts } from "./mounts.ts";
import type { ImageOutcome } from "./provisioning.ts";
import { imageCacheDirectory, sortedKeys } from "./provisioning.ts";

/** What a process asks a VM for: its workspace, and the configuration as it loads the configuration itself. */
export type AcquireVmRequest = {
	workspacePath: string;
	plan: GondolinMounts;
	/** What was established about the image a VM boots from, once the boot confirmed it; `undefined` otherwise. */
	describeImage?: () => ImageOutcome | undefined;
};

/**
 * A VM for this process's Guest: its own, or one another Pi process keeps for the workspace and plan. Its
 * files and shell are reachable as `GuestIo` defines them. Closing an owned VM ends it and withdraws it from
 * the registry; closing a joined VM only detaches from it. `lost` settles once a joined VM can no longer be
 * reached, because the process keeping it exited. It never settles for an owned VM. `imageOutcome` is what its
 * owner established about the image the VM boots from: a joiner confirms nothing and is told what it joined.
 */
export type AcquiredVm = GuestIo & {
	close(): Promise<void>;
	lost: Promise<unknown>;
	imageOutcome?: ImageOutcome;
};

export type AcquireVmOptions = {
	/** Boot a VM and register it, joining nothing. */
	takeOver?: boolean;
	/** Another Pi process holds the election, starting the VM for this workspace. */
	onWaiting?: (holder: { pid: number }) => void;
};

export type AcquireVm = (
	request: AcquireVmRequest,
	boot: () => Promise<VM>,
	options?: AcquireVmOptions,
) => Promise<AcquiredVm>;

/** Gondolin's session registry and attach IPC, at the two functions a process reaches a kept VM through. */
export type SessionRegistry = {
	findSession: typeof findSession;
	connectToSession: typeof connectToSession;
};

export type PeersOptions = {
	/** Where the registry's entries and their election locks live. */
	registryDir: string;
	gondolin: SessionRegistry;
};

export function vmRegistryDirectory(): string {
	return path.join(imageCacheDirectory(), "registry");
}

/**
 * What a VM is booted for, as far as joining it goes: the workspace and every part of the plan but the
 * provider instances, which each process builds for itself.
 */
export function planIdentity(request: AcquireVmRequest): string {
	const { mounts: _mounts, ...plan } = request.plan;
	return JSON.stringify({ workspacePath: request.workspacePath, plan }, sortedKeys);
}

/** One boot's registry entry: `<identity>.json` is not reused, so the file is the owner's alone to withdraw. */
type RegistryEntry = {
	version: 1;
	/** The process that booted the VM and keeps it. */
	pid: number;
	startedAt: string;
	/** The VM's Gondolin session, as `findSession` lists it. */
	vmId: string;
	workspacePath: string;
	/** What the owner established about the image the VM boots from, when the boot confirmed one. */
	image?: ImageOutcome;
};

export function createPeers(options: PeersOptions): { acquire: AcquireVm } {
	const digestOf = (request: AcquireVmRequest) => createHash("sha256").update(planIdentity(request)).digest("hex");

	async function readEntry(entryFile: string): Promise<RegistryEntry | undefined> {
		const entry = await readFile(entryFile, "utf8")
			.then((content) => JSON.parse(content) as Partial<RegistryEntry> | null)
			.catch(() => null);
		const { pid, startedAt, vmId } = entry ?? {};
		if (
			typeof pid !== "number" ||
			!Number.isInteger(pid) ||
			pid <= 0 ||
			typeof startedAt !== "string" ||
			typeof vmId !== "string"
		)
			return undefined;
		// Only a ready image has a VM to join; anything else a file may say about it is not believed.
		const { image, ...record } = entry as RegistryEntry;
		return image?.status === "ready" ? { ...record, image } : record;
	}

	/** Writes the entry in full or not at all: a reader never sees half of one. */
	async function writeEntry(entryFile: string, entry: RegistryEntry): Promise<void> {
		const pending = `${entryFile}.${process.pid}-${randomUUID().slice(0, 8)}.pending`;
		await writeFile(pending, JSON.stringify(entry));
		await rename(pending, entryFile);
	}

	/**
	 * The entries kept for what `request` asks, newest first, as far as their owners live. One left behind by
	 * a process that died is removed: nobody is left to withdraw it.
	 */
	async function liveEntries(request: AcquireVmRequest): Promise<RegistryEntry[]> {
		const prefix = `${digestOf(request)}.`;
		const files = await readdir(options.registryDir).catch(() => [] as string[]);
		const entries = await Promise.all(
			files
				.filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
				.map(async (file) => {
					const entryFile = path.join(options.registryDir, file);
					const entry = await readEntry(entryFile);
					if (entry && isAlive(entry.pid)) return entry;
					await rm(entryFile, { force: true });
					return undefined;
				}),
		);
		return entries
			.filter((entry) => entry !== undefined)
			.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
	}

	/** The VM a live owner keeps for what `request` asks, attached; `undefined` when there is none to join. */
	async function joinKeptVm(request: AcquireVmRequest): Promise<AcquiredVm | undefined> {
		for (const entry of await liveEntries(request)) {
			// An owner whose Gondolin session is gone has nothing to join, whatever became of its VM.
			const session = await options.gondolin.findSession(entry.vmId).catch(() => null);
			if (!session?.alive) continue;
			const joined = await joinVm(session, request.plan, options.gondolin.connectToSession);
			if (joined) return { ...joined, imageOutcome: entry.image };
		}
		return undefined;
	}

	function ownVm(vm: VM, entryFile: string, imageOutcome: ImageOutcome | undefined): AcquiredVm {
		return {
			id: vm.id,
			fs: vm.fs,
			exec: (command, execOptions) => vm.exec(command, execOptions),
			lost: new Promise<unknown>(() => {}),
			...(imageOutcome ? { imageOutcome } : {}),
			close: async () => {
				// Withdrawn before the VM goes, so that the next process boots instead of joining a closing VM.
				await rm(entryFile, { force: true });
				await vm.close();
			},
		};
	}

	async function acquire(
		request: AcquireVmRequest,
		boot: () => Promise<VM>,
		acquireOptions: AcquireVmOptions = {},
	): Promise<AcquiredVm> {
		const digest = digestOf(request);
		return withFileLock(
			path.join(options.registryDir, `${digest}.lock`),
			{
				activity: `starting the Gondolin VM for ${request.workspacePath}`,
				onLocked: (holder) => acquireOptions.onWaiting?.({ pid: holder.pid }),
			},
			async () => {
				const joined = acquireOptions.takeOver ? undefined : await joinKeptVm(request);
				if (joined) return joined;
				const vm = await boot();
				// Read after the boot: a prepared image is confirmed in the VM it booted, which is what there is to tell a joiner.
				const image = request.describeImage?.();
				const entryFile = path.join(options.registryDir, `${digest}.${randomUUID()}.json`);
				try {
					await writeEntry(entryFile, {
						version: 1,
						pid: process.pid,
						startedAt: new Date().toISOString(),
						vmId: vm.id,
						workspacePath: request.workspacePath,
						...(image ? { image } : {}),
					});
				} catch (error) {
					// A VM nobody can find is nobody's to use.
					await vm.close().catch(() => {});
					throw error;
				}
				return ownVm(vm, entryFile, image);
			},
		);
	}

	return { acquire };
}
