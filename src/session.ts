import path from "node:path";
import type { VM, VMOptions } from "@earendil-works/gondolin";
import { type Guest, openGuest } from "./guest.ts";
import { type GondolinMounts, GUEST_WORKSPACE } from "./mounts.ts";
import { initializeOverlays } from "./overlays.ts";
import {
	ImageBuildError,
	type ImageOutcome,
	type ImageSelection,
	type ImageToBoot,
	imageCacheDirectory,
	type PrepareImageOptions,
	selectImage,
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
	createVm: (options: VMOptions) => Promise<VM>;
	loadPlan: () => Promise<GondolinMounts>;
	report?: SessionReport;
	workspacePath: string;
};

export class NothingToRebuildError extends Error {
	constructor() {
		super("Nothing to rebuild: gondolin.json does not declare provision.packages.");
		this.name = "NothingToRebuildError";
	}
}

export type Session = {
	guest(): Promise<Guest>;
	shutdown(): Promise<void>;
	/**
	 * Boots a new Guest from a rebuilt image, after the agent went idle when `waitForIdle` is given. A rebuild
	 * already running is joined. Throws `NothingToRebuildError` before touching anything when no packages are declared.
	 */
	rebuild(waitForIdle?: () => Promise<void>): Promise<Guest>;
	snapshot(): SessionSnapshot;
};

const STATUS_LINE_MAX = 120;

function forStatusLine(line: string): string {
	return line.length > STATUS_LINE_MAX ? `${line.slice(0, STATUS_LINE_MAX - 1)}…` : line;
}

type Transition = { kind: "boot" | "rebuild"; promise: Promise<unknown> };

const silent: SessionReport = {
	status: () => {},
	notify: () => {},
};

export function createSession(options: SessionOptions): Session {
	const report = options.report ?? silent;
	let running: { guest: Guest; vm: VM } | undefined;
	let image: ImageSelection = { source: "default" };
	let imageOutcome: ImageOutcome | undefined;
	let transition: Transition | undefined;

	function startTransition<T>(kind: Transition["kind"], work: () => Promise<T>): Promise<T> {
		const promise = work().finally(() => {
			if (transition?.promise === promise) transition = undefined;
		});
		transition = { kind, promise };
		return promise;
	}

	function imageOptions(selection: ImageSelection, force: boolean): PrepareImageOptions {
		const packages = selection.source === "provision" ? selection.packages : [];
		return {
			cacheDir: imageCacheDirectory(),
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

	async function boot(plan: GondolinMounts | undefined, force: boolean): Promise<Guest> {
		report.status(`Gondolin: starting ${GUEST_WORKSPACE}`, "accent");
		try {
			const loaded = plan ?? (await options.loadPlan());
			image = loaded.image;
			imageOutcome = undefined;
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
				toBoot = await selectImage(loaded.image, imageOptions(loaded.image, force));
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
			let guest: Guest;
			try {
				// Gondolin's builder skips packages it cannot resolve, so the booted guest is where a prepared
				// image is confirmed, before anything runs in the VM. One that lacks a package is removed from
				// the cache there and then; the boot ends with the packages it lacked.
				imageOutcome = toBoot.prepared ? await toBoot.confirm(vm.fs) : undefined;
				if (imageOutcome?.status === "missing") throw imageOutcome.error;
				// exec waits for the VFS bind mounts, so the internal lower layers exist before the overlays
				// are assembled. A VM whose mounts differ from the configuration is never published.
				await initializeOverlays(vm, loaded.overlays);
				guest = await openGuest(vm, loaded, options.workspacePath);
			} catch (error) {
				await vm.close().catch((closeError) => {
					report.notify(`Gondolin: could not close the VM after a startup failure: ${String(closeError)}`, "error");
				});
				throw error;
			}
			running = { guest, vm };
			report.status(`Gondolin: ${guest.id.slice(0, 8)} (${GUEST_WORKSPACE})`, "accent");
			report.notify(`Gondolin VM ready. ${options.workspacePath} is mounted at ${GUEST_WORKSPACE}.`, "info");
			return guest;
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
				if (!inflight) return startTransition("boot", () => boot(undefined, false));
				// A boot in flight is shared, its failure included. A rebuild in flight is waited out: a Guest
				// is booted afterwards when the rebuild left none, from the image that is still cached.
				if (inflight.kind === "boot") return inflight.promise as Promise<Guest>;
				await inflight.promise.catch(() => {});
			}
		},

		async shutdown(): Promise<void> {
			await awaitTransition();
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
				return boot(plan, true);
			});
		},

		snapshot(): SessionSnapshot {
			return { guest: running?.guest, image, imageOutcome };
		},
	};
}
