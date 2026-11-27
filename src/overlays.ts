// Prepare OverlayFS mounts inside the guest. Each configured overlay combines its read-only lower
// mounts with an ephemeral upper layer on the root disk and exposes the merged view at the target.

import type { ExecOptions } from "@earendil-works/gondolin";
import type { OverlayPlan } from "./mounts.ts";

/** The part of a guest command result that overlay setup inspects; Gondolin's `ExecResult` satisfies it. */
export type OverlayExecResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
};

/** The guest command surface needed to prepare overlays; Gondolin's VM satisfies it. */
export type OverlayGuest = {
	exec(command: string[], options?: ExecOptions): PromiseLike<OverlayExecResult>;
};

// The guest image ships OverlayFS as a module; on a kernel with it built in there is nothing to load.
const OVERLAYFS_PROBE = [
	"set -eu",
	"/sbin/modprobe overlay > /dev/null 2>&1 || true",
	"grep -qw overlay /proc/filesystems",
].join("\n");

// Mounting over a non-empty directory would hide the guest's own files, so refuse instead.
const EMPTY_TARGET_CHECK = [
	"set -eu",
	'target="$1"',
	'if [ -d "$target" ] && [ -n "$(/bin/ls -A -- "$target")" ]; then',
	'  echo "target already exists and is not empty: $target" >&2',
	"  exit 1",
	"fi",
].join("\n");

/**
 * Prepare every configured overlay inside the guest. The first failure stops with its context, so the
 * caller can close the VM instead of publishing it with different mount semantics.
 */
export async function initializeOverlays(guest: OverlayGuest, overlays: readonly OverlayPlan[]): Promise<void> {
	if (overlays.length === 0) return;
	const probe = await guest.exec(["/bin/sh", "-c", OVERLAYFS_PROBE]);
	if (probe.exitCode !== 0) {
		throw new Error(
			"OverlayFS is not available in the Gondolin guest: overlay is missing from /proc/filesystems after modprobe",
		);
	}

	for (const { name, lowerLayers, guestPath, upperDir, workDir } of overlays) {
		// Configured paths are passed as arguments, never interpolated into scripts or mount options.
		await run(
			guest,
			["/bin/sh", "-c", EMPTY_TARGET_CHECK, "sh", guestPath],
			name,
			"refusing to mount over a non-empty target",
		);
		await run(
			guest,
			["/bin/mkdir", "-p", upperDir, workDir, guestPath],
			name,
			"could not create the overlay directories",
		);
		const options = `lowerdir=${lowerLayers.map((layer) => layer.mountPath).join(":")},upperdir=${upperDir},workdir=${workDir}`;
		await run(
			guest,
			["/bin/mount", "-t", "overlay", "overlay", "-o", options, "--", guestPath],
			name,
			`could not mount the overlay at ${guestPath}`,
		);
	}
}

async function run(guest: OverlayGuest, command: string[], overlay: string, failure: string): Promise<void> {
	const result = await guest.exec(command);
	if (result.exitCode === 0) return;
	const detail = result.stderr.trim() || result.stdout.trim();
	throw new Error(`Overlay "${overlay}": ${failure} (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
}
