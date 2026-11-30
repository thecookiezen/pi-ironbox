// Guest image fixtures shared by the suites that prepare or boot images without Gondolin's real builder.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AssetManifest, BuildConfig } from "@earendil-works/gondolin";

const ASSETS = { kernel: "vmlinuz-virt", initramfs: "initramfs.cpio.lz4", rootfs: "rootfs.ext4" };
export const DEFAULT_PACKAGE_LIST =
	"linux-virt rng-tools bash ca-certificates ca-certificates-bundle curl e2fsprogs e2fsprogs-extra nodejs npm uv python3 openssh";

/**
 * Writes a complete image whose assets depend on the configured packages and on `mark`, with a manifest that
 * Gondolin's own `verifyAssets` accepts.
 */
export async function writeImageAssets(
	outputDir: string,
	config: BuildConfig,
	variant: { buildId: string; mark?: string } = { buildId: "9ec8f6c5-bd1f-5ac8-9bc2-2efd531c2359" },
): Promise<{ outputDir: string; manifestPath: string; manifest: AssetManifest }> {
	await mkdir(outputDir, { recursive: true });
	const checksums: Record<string, string> = {};
	for (const [asset, file] of Object.entries(ASSETS)) {
		const content = `${file}: ${config.alpine?.rootfsPackages?.join(" ")}${variant.mark ? ` ${variant.mark}` : ""}`;
		await writeFile(path.join(outputDir, file), content);
		checksums[asset] = createHash("sha256").update(content).digest("hex");
	}
	const manifest: AssetManifest = {
		version: 1,
		buildId: variant.buildId,
		config,
		buildTime: "2025-11-29T10:00:00.000Z",
		assets: ASSETS,
		checksums: checksums as AssetManifest["checksums"],
	};
	const manifestPath = path.join(outputDir, "manifest.json");
	await writeFile(manifestPath, JSON.stringify(manifest));
	return { outputDir, manifestPath, manifest };
}

/** The lines Gondolin's builder reports while it installs `packages`. */
export function buildOutput(...packages: string[]): string[] {
	return [
		`Installing rootfs packages: ${DEFAULT_PACKAGE_LIST} ${packages.join(" ")}`,
		"Creating rootfs ext4 image...",
		"Build complete!",
	];
}

/** Alpine's `/lib/apk/db/installed` for exactly these packages; each also provides its `cmd:` when it has one. */
export function apkInstalledDb(...packages: string[]): string {
	return packages.map((name) => `C:Q1checksum\nP:${name}\nV:1.0-r0\np:cmd:${name}=1.0-r0\n`).join("\n");
}
