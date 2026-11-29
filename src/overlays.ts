// Prepare OverlayFS mounts inside the guest. Each configured overlay combines its read-only lower
// mounts with an ephemeral upper layer on the root disk and exposes the merged view at the target.
//
// Why a guest-kernel mount instead of Gondolin's host-side VFS layer: the merged view must be a real
// mount inside the guest so file tools and shell commands observe the same content, and writes must
// stay on the VM's throwaway copy-on-write root disk so they vanish with it. Gondolin's ShadowProvider
// only wraps write policy ("deny" or an in-memory tmpfs shadow): no multi-layer lowerdirs, no copy-up
// or whiteouts, and guest writes would materialize on the host. The guest daemon protocol has no mount
// operation, and Gondolin's own `gondolin.overlay` boot flag assembles a whole-root overlay only (for
// raw-disk VMMs such as Firecracker), so the single argv-form mount below is the minimal guest
// interaction; revisit if the daemon gains a mount op. The guest kernel ships OverlayFS as a loadable
// module (the image build copies it into the initramfs), hence the best-effort modprobe attempt before
// reading /proc/filesystems.

import type { OverlayPlan } from "./mounts.ts";

/** The part of a guest command result that overlay setup inspects; Gondolin's `ExecResult` satisfies it. */
export type OverlayExecResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

export type OverlayFs = {
	listDir(dirPath: string): Promise<string[]>;
	mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
	readFile(filePath: string, options: { encoding: BufferEncoding }): Promise<string>;
};

export type OverlayGuest = {
	exec(command: string[]): PromiseLike<OverlayExecResult>;
	fs: OverlayFs;
};

// Loading the module fails harmlessly on a kernel with OverlayFS built in; the /proc/filesystems
// check below decides whether the guest can mount overlays at all.
const OVERLAY_FILESYSTEM_PATTERN = /\boverlay\b/;
const GUEST_PROC_FILESYSTEMS = "/proc/filesystems";

/**
 * Prepare every configured overlay inside the guest. The first failure stops with its context, so the
 * caller can close the VM instead of publishing it with different mount semantics.
 */
export async function initializeOverlays(guest: OverlayGuest, overlays: readonly OverlayPlan[]): Promise<void> {
	if (overlays.length === 0) return;
	await loadOverlayModule(guest);
	const filesystems = await guest.fs.readFile(GUEST_PROC_FILESYSTEMS, { encoding: "utf8" });
	if (!OVERLAY_FILESYSTEM_PATTERN.test(filesystems)) {
		throw new Error(
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		);
	}

	for (const { name, lowerLayers, guestPath, upperDir, workDir } of overlays) {
		await refuseNonEmptyTarget(guest, name, guestPath);
		await createDirectories(guest, name, [upperDir, workDir, guestPath]);
		// Configured paths are passed as arguments, never interpolated into mount options.
		const options = `lowerdir=${lowerLayers.map((layer) => layer.mountPath).join(":")},upperdir=${upperDir},workdir=${workDir}`;
		await run(
			guest,
			["/bin/mount", "-t", "overlay", "overlay", "-o", options, "--", guestPath],
			name,
			`could not mount the overlay at ${guestPath}`,
		);
	}
}

async function loadOverlayModule(guest: OverlayGuest): Promise<void> {
	try {
		await guest.exec(["/sbin/modprobe", "overlay"]);
	} catch {
		// Without the loader or with OverlayFS built in, only the filesystem check can decide.
	}
}

/** Mounting over a non-empty directory would hide the guest's own files, so refuse instead. */
async function refuseNonEmptyTarget(guest: OverlayGuest, overlay: string, target: string): Promise<void> {
	let entries: string[];
	try {
		entries = await guest.fs.listDir(target);
	} catch {
		return; // A missing target is fine; the directories are created next.
	}
	if (entries.length > 0) throw new Error(`Overlay "${overlay}": refusing to mount over a non-empty target: ${target}`);
}

async function createDirectories(guest: OverlayGuest, overlay: string, directories: readonly string[]): Promise<void> {
	try {
		for (const directory of directories) await guest.fs.mkdir(directory, { recursive: true });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Overlay "${overlay}": could not create the overlay directories: ${detail}`, {
			cause: error,
		});
	}
}

async function run(guest: OverlayGuest, command: string[], overlay: string, failure: string): Promise<void> {
	const result = await guest.exec(command);
	if (result.exitCode === 0) return;
	const detail = result.stderr.trim() || result.stdout.trim();
	throw new Error(`Overlay "${overlay}": ${failure} (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
}
