/*
 The VMs a Pi process keeps while Pi replaces its extension runtime. `/reload`, `/new`, `/resume`, and `/fork`
 end one runtime and start another in the same process. With `keepVmAlive` the VM outlives the runtime that
 booted it, and the next one takes it over instead of booting.

 A runtime knows its predecessor's VM through the process's VM factory: the one thing a runtime shares with the
 runtime it replaces, and with no other Pi process. Every VM a process boots comes from that factory, so what
 the process keeps about them is kept with it. Pi re-imports the extension's modules on /reload, which leaves
 nothing of module state, so index.ts takes the factory from this module, which creates it once per process,
 and each factory's kept VMs live on globalThis.

 A runtime registers a VM as kept from the moment its boot starts, until the VM ends. A runtime replacing it
 mid-boot therefore waits for that boot instead of starting another. What a runtime kept for something else
 than its successor is booted for is the successor's to close: the runtime that kept it is gone, and nothing
 will use it again.
*/

import { VM, type VMOptions } from "@earendil-works/gondolin";
import type { Guest } from "./guest.ts";
import type { ImageOutcome } from "./provisioning.ts";
import type { HeldVm } from "./session.ts";

/** Boots a VM: a Session's `createVm`. One function per Pi process, shared by every runtime of it. */
export type VmFactory = (options: VMOptions) => Promise<VM>;

const VM_FACTORY = Symbol.for("pi-ironbox.vm-factory");
const KEPT_VMS = Symbol.for("pi-ironbox.kept-vms");
type ProcessGlobals = typeof globalThis & Record<symbol, unknown>;

/** Gondolin as the VM factory of this process: the same function for every runtime of the process. */
export function processVmFactory(): VmFactory {
	const global = globalThis as ProcessGlobals;
	let factory = global[VM_FACTORY] as VmFactory | undefined;
	if (!factory) {
		factory = (options: VMOptions) => VM.create(options);
		global[VM_FACTORY] = factory;
	}
	return factory;
}

/** A Guest over the VM it runs in, with what was established about that VM's image, as one runtime hands it to the next. */
export type KeptVm = {
	guest: Guest;
	vm: HeldVm;
	imageOutcome: ImageOutcome | undefined;
};

/** A VM a process keeps for the next runtime of the `VmFactory` that booted it. */
export type Kept = {
	/** What the VM was booted for, as peers.ts identifies a workspace and plan. */
	identity: string;
	/** Settles to the VM once its boot ended, or rejects with why its boot failed. */
	ready: Promise<KeptVm>;
};

export type KeptVms = {
	/** Registers a VM the process keeps, from the start of its boot until it ends. */
	keep(identity: string, ready: Promise<KeptVm>): Kept;
	/** Withdraws a kept VM when it ended or its boot failed. One that replaced it in the meantime stays. */
	release(entry: Kept): void;
	/**
	 * The VM kept for `identity`, once its boot ended. `undefined` when there is none or its boot failed, which
	 * leaves the caller to boot one.
	 */
	take(identity: string): Promise<Kept | undefined>;
	/** The kept VMs booted for something else than `identity`. */
	others(identity: string): Kept[];
};

/** The kept VMs of the process that boots its VMs with `factory`. */
export function keptVmsOf(factory: VmFactory): KeptVms {
	const global = globalThis as ProcessGlobals;
	const registries = (global[KEPT_VMS] ?? new WeakMap<VmFactory, KeptVms>()) as WeakMap<VmFactory, KeptVms>;
	global[KEPT_VMS] = registries;
	const existing = registries.get(factory);
	if (existing) return existing;

	const entries = new Map<string, Kept>();
	const kept: KeptVms = {
		keep(identity, ready) {
			// A successor that never comes must not see the failure of a boot it would have waited for.
			ready.catch(() => {});
			const entry = { identity, ready };
			entries.set(identity, entry);
			return entry;
		},
		release(entry) {
			if (entries.get(entry.identity) === entry) entries.delete(entry.identity);
		},
		async take(identity) {
			const entry = entries.get(identity);
			if (!entry) return undefined;
			try {
				await entry.ready;
				return entry;
			} catch {
				kept.release(entry);
				return undefined;
			}
		},
		others(identity) {
			return [...entries.values()].filter((entry) => entry.identity !== identity);
		},
	};
	registries.set(factory, kept);
	return kept;
}
