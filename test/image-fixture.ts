// Guest image fixtures shared by the suites that prepare or boot images without Gondolin's real builder: image
// assets that Gondolin's own verifyAssets accepts, a fake builder that writes them and reports its progress through
// the line sink, and an in-memory SelectImage for the Session suite, which never touches a cache.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	type AssetManifest,
	type BuildConfig,
	type BuildOptions,
	verifyAssets as realVerifyAssets,
} from "@earendil-works/gondolin";
import { vi } from "vitest";
import {
	ImageBuildError,
	type ImageBuilder,
	type ImageOutcome,
	type ImageSelection,
	type PreparedImage,
	type ProvisionedGuest,
	ProvisionedPackagesMissingError,
	type SelectImage,
} from "../src/provisioning.ts";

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

/** Records what Gondolin's builder is asked to build; reports its progress through the line sink, never stderr. */
export function fakeBuilder() {
	return {
		buildAssets: vi.fn(async (config: BuildConfig, options: BuildOptions, onLine: (line: string) => void) => {
			// Like Gondolin, the builder reports its progress as it goes.
			const declared = (config.alpine?.rootfsPackages ?? []).filter(
				(name) => !DEFAULT_PACKAGE_LIST.split(" ").includes(name),
			);
			for (const line of buildOutput(...declared)) onLine(line);
			return writeImageAssets(options.outputDir, config);
		}),
		verifyAssets: vi.fn(realVerifyAssets),
	} satisfies ImageBuilder;
}

/** How one build of the fake SelectImage ends, in the order the builds come. */
export type FakeBuildCue =
	| { kind: "fail"; message: string; logPath: string }
	| { kind: "hang"; until: Promise<void> }
	/** Reports these lines instead of Gondolin's usual ones. */
	| { kind: "report"; lines: string[] };

// Alpine's record of what is installed, where the real Confirmation reads it too.
const APK_INSTALLED_DB = "/lib/apk/db/installed";

/**
 * An in-memory SelectImage: no cache directory, no builder, no stderr. A prepared image is built on its first
 * selection and reused after that, rebuilt when the Session forces it, and confirmed against the recording guest's
 * package database. Builds take `cues` one at a time; a build without a cue reports Gondolin's usual lines.
 */
export function fakeSelectImage() {
	/** Every selection in order, with the `force` the Session asked for. */
	const calls: Array<{ selection: ImageSelection; force: boolean }> = [];
	const cues: FakeBuildCue[] = [];
	const cache = new Map<string, PreparedImage>();
	let builds = 0;

	const selectImage: SelectImage = async (selection, options) => {
		const force = options.force ?? false;
		calls.push({ selection, force });
		if (selection.source !== "provision") {
			return { prepared: false, imagePath: selection.source === "image" ? selection.image : undefined };
		}
		const { packages } = selection;
		const key = packages.join(" ");
		const cached = force ? undefined : cache.get(key);
		// Like the real cache, a hit offers the same image as reused.
		if (cached) {
			const reused: PreparedImage = { ...cached, status: "reused" };
			return { prepared: true, imagePath: reused.imagePath, confirm: (guest) => confirm(reused, guest) };
		}

		builds++;
		const cue = cues.shift();
		if (cue?.kind === "hang") await cue.until;
		for (const line of cue?.kind === "report" ? cue.lines : buildOutput(...packages)) options.onProgress?.(line);
		if (cue?.kind === "fail") throw new ImageBuildError(cue.message, cue.logPath);

		const image: PreparedImage = {
			imagePath: `/fake-cache/images/${packages.join("+")}`,
			cacheKey: key,
			status: cache.has(key) ? "rebuilt" : "built",
			packages,
			builtAt: new Date().toISOString(),
			logPath: `/fake-cache/logs/${packages.join("+")}.log`,
		};
		cache.set(key, image);
		return { prepared: true, imagePath: image.imagePath, confirm: (guest) => confirm(image, guest) };
	};

	return {
		selectImage,
		calls,
		cues,
		cache,
		get builds() {
			return builds;
		},
	};
}

/** The Confirmation over the recording guest: reads Alpine's installed database and names what the image lacks. */
async function confirm(image: PreparedImage, guest: ProvisionedGuest): Promise<ImageOutcome> {
	const installed = await guest.readFile(APK_INSTALLED_DB, { encoding: "utf8" });
	const present = new Set<string>();
	for (const line of installed.split("\n")) {
		if (line.startsWith("P:")) present.add(line.slice(2));
		else if (line.startsWith("p:"))
			for (const token of line.slice(2).split(" ")) if (token) present.add(token.split("=")[0]);
	}
	const missing = image.packages.filter((name) => !present.has(name)).sort();
	return missing.length
		? { status: "missing", image, missing, error: new ProvisionedPackagesMissingError(missing) }
		: { status: "ready", image };
}
