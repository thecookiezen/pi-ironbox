import path from "node:path";
import type { VM, VMOptions } from "@earendil-works/gondolin";
import { type Guest, type GuestIo, openGuest } from "./guest.ts";
import { type Kept, type KeptVm, keptVmsOf } from "./kept.ts";
import { type GondolinMounts, GUEST_WORKSPACE } from "./mounts.ts";
import { initializeOverlays } from "./overlays.ts";
import { type AcquireVm, type AcquireVmOptions, planIdentity } from "./peers.ts";
import {
	ImageBuildError,
	type ImageOutcome,
	type ImageSelection,
	type ImageToBoot,
	type SelectImage,
	type SelectImageOptions,
} from "./provisioning.ts";

export type SessionSnapshot = {
	guest: Guest | undefined;
	image: ImageSelection;
	imageOutcome: ImageOutcome | undefined;
};

export type StatusTone = "accent" | "muted" | "error";
export type NoticeLevel = "info" | "warning" | "error";

export type SessionReport = {
	status(text: string | undefined, tone: StatusTone): void;
	notify(text: string, level: NoticeLevel): void;
};

export type SessionOptions = {
	/**
	 * Boots a VM. One function per Pi process, shared by every runtime of it: it is how a runtime knows the
	 * VM its predecessor kept for it, as no other Pi process has the same factory.
	 */
	createVm: (options: VMOptions) => Promise<VM>;
	loadPlan: () => Promise<GondolinMounts>;
	selectImage: SelectImage;
	/**
	 * Boots a VM or joins the one another Pi process keeps for the workspace and plan, as `keepVmAlive` asks.
	 * Without it there is nobody to share with, and every VM is the Session's own.
	 */
	acquireVm?: AcquireVm;
	report?: SessionReport;
	workspacePath: string;
};

/** Why Pi ends a runtime: `quit` ends the process's work with the Guest, the others replace the runtime. */
export type SessionShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

export type Session = {
	guest(): Promise<Guest>;
	/**
	 * Ends the Guest, after any boot or rebuild in flight. A runtime that Pi replaces (`reload`, `new`,
	 * `resume`, `fork`) leaves a VM kept with `keepVmAlive` to its successor, which takes it over instead
	 * of booting one.
	 */
	shutdown(reason?: SessionShutdownReason): Promise<void>;
	/**
	 * Boots a new Guest from a rebuilt image, after the agent went idle when `waitForIdle` is given. A rebuild
	 * already running is joined. Throws `NothingToRebuildError` before touching anything when no packages are declared.
	 */
	rebuild(waitForIdle?: () => Promise<void>): Promise<Guest>;
	snapshot(): SessionSnapshot;
};

export class NothingToRebuildError extends Error {
	constructor() {
		super("Nothing to rebuild: gondolin.json does not declare provision.packages.");
		this.name = "NothingToRebuildError";
	}
}

const STATUS_LINE_MAX = 120;

function forStatusLine(line: string): string {
	return line.length > STATUS_LINE_MAX ? `${line.slice(0, STATUS_LINE_MAX - 1)}…` : line;
}

type Transition = { kind: "boot" | "rebuild"; promise: Promise<unknown> };

/** A VM the Session runs a Guest in: one it booted, or one another Pi process keeps for the workspace and
 * plan. A joined VM ends with the process that keeps it, which `lost` reports; the Session's own never does.
 * `imageOutcome` is what the process that booted the VM established about its image, as far as it told.
 */
export type HeldVm = GuestIo & {
	close(): Promise<void>;
	lost?: Promise<unknown>;
	imageOutcome?: ImageOutcome;
};

/** A Guest over the VM it runs in, and what the Session keeps to show for it. */
type Running = KeptVm & { kept?: Kept };

const silent: SessionReport = {
	status: () => {},
	notify: () => {},
};

export function createSession(options: SessionOptions): Session {
	const report = options.report ?? silent;
	let running: Running | undefined;
	let image: ImageSelection = { source: "default" };
	let imageOutcome: ImageOutcome | undefined;
	let transition: Transition | undefined;
	const keptVms = keptVmsOf(options.createVm);
	/** The VM registered for this process's next runtime, from the start of its boot until it ends. */
	let kept: Kept | undefined;

	function startTransition<T>(kind: Transition["kind"], work: () => Promise<T>): Promise<T> {
		const promise = work().finally(() => {
			if (transition?.promise === promise) transition = undefined;
		});
		transition = { kind, promise };
		return promise;
	}

	function imageOptions(selection: ImageSelection, force: boolean): SelectImageOptions {
		const packages = selection.source === "provision" ? selection.packages : [];
		return {
			force,
			onProgress: (line) =>
				report.status(`Gondolin: building image for [${packages.join(", ")}]: ${forStatusLine(line)}`, "accent"),
			onLocked: ({ pid }) =>
				report.status(
					`Gondolin: waiting for Pi session ${pid}, which is building the image for [${packages.join(", ")}]`,
					"accent",
				),
		};
	}

	const identityOf = (loaded: GondolinMounts) => planIdentity({ workspacePath: options.workspacePath, plan: loaded });

	function releaseKept(): void {
		if (kept) keptVms.release(kept);
		kept = undefined;
	}

	/** Boots a VM from the selected image and prepares it, confirmations and overlays included. */
	async function bootVm(loaded: GondolinMounts, force: boolean): Promise<VM> {
		if (loaded.image.source === "provision") {
			const { packages } = loaded.image;
			report.notify(
				`Gondolin: ${force ? "rebuilding" : "preparing"} an image with ${packages.join(", ")}. Building takes several minutes; the status line shows progress and /gondolin image logs the output.`,
				"info",
			);
		}
		// The image is settled before the VM is created because it decides what boots: a configured one as
		// written, a prepared one from the cache or built now, built again when `force`.
		let toBoot: ImageToBoot;
		try {
			toBoot = await options.selectImage(loaded.image, imageOptions(loaded.image, force));
		} catch (error) {
			// The log of a failed build is what /gondolin image logs shows afterwards.
			if (error instanceof ImageBuildError) imageOutcome = { status: "failed", logPath: error.logPath, error };
			throw error;
		}
		const vm = await options.createVm({
			sessionLabel: `pi ${path.basename(options.workspacePath)}`,
			// The selected image replaces Gondolin's default one; the root disk stays a temporary copy-on-write
			// overlay of it, so session writes never reach the image.
			...(toBoot.imagePath ? { sandbox: { imagePath: toBoot.imagePath } } : {}),
			rootfs: { mode: "cow", size: loaded.rootfsSize },
			// Build tools need scratch space beyond the default memory-backed /tmp capacity.
			tmpfs: {},
			env: { TMPDIR: "/tmp" },
			vfs: { mounts: loaded.mounts },
		});
		try {
			// Gondolin's builder skips packages it cannot resolve, so the booted guest is where a prepared
			// image is confirmed, before anything runs in the VM. One that lacks a package is removed from
			// the cache there and then; the boot ends with the packages it lacked.
			imageOutcome = toBoot.prepared ? await toBoot.confirm(vm.fs) : undefined;
			if (imageOutcome?.status === "missing") throw imageOutcome.error;
			// exec waits for the VFS bind mounts, so the internal lower layers exist before the overlays
			// are assembled. A VM whose mounts differ from the configuration is never published.
			await initializeOverlays(vm, loaded.overlays);
			return vm;
		} catch (error) {
			await vm.close().catch((closeError) => {
				report.notify(`Gondolin: could not close the VM after a startup failure: ${String(closeError)}`, "error");
			});
			throw error;
		}
	}

	/** The VM for the Guest, booted now or joined, opened for the Guest's files and shell. */
	async function startVm(loaded: GondolinMounts, force: boolean, takeOver: boolean): Promise<Running> {
		const acquireOptions: AcquireVmOptions = {
			takeOver,
			onWaiting: ({ pid }) =>
				report.status(
					`Gondolin: waiting for Pi session ${pid}, which is starting the VM for ${options.workspacePath}`,
					"accent",
				),
		};
		const vm: HeldVm =
			loaded.keepVmAlive && options.acquireVm
				? await options.acquireVm(
						{ workspacePath: options.workspacePath, plan: loaded, describeImage: () => imageOutcome },
						() => bootVm(loaded, force),
						acquireOptions,
					)
				: await bootVm(loaded, force);
		try {
			// For a VM of this Session's own this is what its boot established; for a joined VM, what its owner did.
			return {
				guest: await openGuest(vm, loaded, options.workspacePath),
				vm,
				imageOutcome: vm.imageOutcome ?? imageOutcome,
			};
		} catch (error) {
			await vm.close().catch((closeError) => {
				report.notify(`Gondolin: could not close the VM after a startup failure: ${String(closeError)}`, "error");
			});
			throw error;
		}
	}

	/**
	 * Boots with the VM registered for this process's next runtime from the start, so that a runtime replacing
	 * this one mid-boot waits for that boot instead of starting another.
	 */
	async function startKept(identity: string, start: () => Promise<Running>): Promise<Running> {
		const ready = Promise.withResolvers<KeptVm>();
		kept = keptVms.keep(identity, ready.promise);
		try {
			const started = await start();
			ready.resolve(started);
			return started;
		} catch (error) {
			ready.reject(error);
			releaseKept();
			throw error;
		}
	}

	/**
	 * Closes the VMs this process keeps for something else than `identity`. Their runtimes are gone, and no
	 * runtime to come is booted for them.
	 */
	async function closeStale(identity: string): Promise<void> {
		for (const stale of keptVms.others(identity)) {
			keptVms.release(stale);
			const handed = await stale.ready.catch(() => undefined);
			if (!handed) continue;
			await handed.vm
				.close()
				.catch((error) =>
					report.notify(`Gondolin: could not close a VM kept by an earlier runtime: ${String(error)}`, "error"),
				);
		}
	}

	function publish(started: Running): Guest {
		const current = { ...started, kept };
		running = current;
		imageOutcome = started.imageOutcome;
		// A VM another Pi process keeps ends with that process. Nothing runs in it from then on, and the next
		// request boots a VM of this Session's own.
		current.vm.lost?.then(() => {
			if (running !== current) return;
			running = undefined;
			releaseKept();
			report.status("Gondolin: lost the VM another Pi session kept", "error");
			report.notify(
				"Gondolin: the VM another Pi session kept for this workspace is gone. The next command boots a new one.",
				"warning",
			);
		});
		report.status(`Gondolin: ${current.guest.id.slice(0, 8)} (${GUEST_WORKSPACE})`, "accent");
		report.notify(`Gondolin VM ready. ${options.workspacePath} is mounted at ${GUEST_WORKSPACE}.`, "info");
		return current.guest;
	}

	async function boot(plan: GondolinMounts | undefined, force: boolean, takeOver: boolean): Promise<Guest> {
		report.status(`Gondolin: starting ${GUEST_WORKSPACE}`, "accent");
		try {
			const loaded = plan ?? (await options.loadPlan());
			image = loaded.image;
			imageOutcome = undefined;
			const identity = identityOf(loaded);
			await closeStale(identity);
			if (!loaded.keepVmAlive) return publish(await startVm(loaded, force, takeOver));
			// The runtime this one replaces may keep the VM this one is booted for: it is taken over as it is.
			const handed = await keptVms.take(identity);
			if (handed) {
				kept = handed;
				return publish(await handed.ready);
			}
			return publish(await startKept(identity, () => startVm(loaded, force, takeOver)));
		} catch (error) {
			report.status("Gondolin: startup failed", "error");
			const detail = error instanceof Error ? error.message : String(error);
			report.notify(`Gondolin: startup failed: ${detail}`, "error");
			throw error;
		}
	}

	async function awaitTransition(): Promise<void> {
		for (;;) {
			const inflight = transition;
			if (!inflight) return;
			await inflight.promise.catch(() => {});
		}
	}

	async function closeGuest(): Promise<void> {
		const active = running;
		running = undefined;
		// Withdrawn before the VM goes, so that a successor boots instead of finding a VM that is closing.
		releaseKept();
		if (!active) return;
		report.status("Gondolin: stopping", "muted");
		try {
			await active.vm.close();
		} finally {
			report.status(undefined, "muted");
		}
	}

	async function joinRebuild(): Promise<Guest | undefined> {
		for (;;) {
			const inflight = transition;
			if (!inflight) return undefined;
			if (inflight.kind === "rebuild") return inflight.promise as Promise<Guest>;
			await inflight.promise.catch(() => {});
		}
	}

	return {
		async guest(): Promise<Guest> {
			for (;;) {
				if (running) return running.guest;
				const inflight = transition;
				if (!inflight) return startTransition("boot", () => boot(undefined, false, false));
				// A boot in flight is shared, its failure included. A rebuild in flight is waited out: a Guest
				// is booted afterwards when the rebuild left none, from the image that is still cached.
				if (inflight.kind === "boot") return inflight.promise as Promise<Guest>;
				await inflight.promise.catch(() => {});
			}
		},

		async shutdown(reason: SessionShutdownReason = "quit"): Promise<void> {
			// A runtime that Pi replaces leaves its kept VM to its successor, which finds it by what it was
			// booted for.
			if (reason !== "quit" && kept) return;
			await awaitTransition();
			if (reason !== "quit" && kept) return;
			await closeGuest();
		},

		async rebuild(waitForIdle?: () => Promise<void>): Promise<Guest> {
			const plan = await options.loadPlan();
			if (plan.image.source !== "provision") throw new NothingToRebuildError();
			const joined = await joinRebuild();
			if (joined) return joined;
			// The agent's tools would fail on a Guest that is closed underneath them.
			await waitForIdle?.();
			// The wait yields: a Guest may have been requested in the meantime.
			const joinedLater = await joinRebuild();
			if (joinedLater) return joinedLater;
			return startTransition("rebuild", async () => {
				await closeGuest();
				// The Guest is booted from the rebuilt image, so in a VM of this Session's own: a VM another
				// process keeps still runs the image it has.
				return boot(plan, true, true);
			});
		},

		snapshot(): SessionSnapshot {
			return { guest: running?.guest, image, imageOutcome };
		},
	};
}
