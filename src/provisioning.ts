// Prepare guest images that already contain the packages declared in the global configuration.
//
// Gondolin's default image is the same for every session, and the temporary copy-on-write root disk
// discards whatever `apk add` installs. A prepared image keeps those packages across sessions: it is
// built once from Gondolin's default build configuration plus the declared packages, cached under a
// key derived from the build inputs, and booted like any other image, still behind a disposable root
// disk so session writes never reach the cached image.
//
// This module owns the prepared image end to end. It selects the image a Session boots from the cache, or
// built now and, once a VM booted from it, confirms in the guest that every declared package is installed,
// removing an image that lacks one so that it is never booted again. It returns what became of the image as
// an outcome the Session keeps for /gondolin; eviction sits here, beside the cache it invalidates.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	type Architecture,
	type BuildConfig,
	type BuildOptions,
	type BuildResult,
	buildAssets,
	getAssetVersion,
	getDefaultArch,
	getDefaultBuildConfig,
	loadAssetManifest,
	loadGuestAssets,
	verifyAssets,
} from "@earendil-works/gondolin";
import { withFileLock } from "./lock.ts";

export type ImageSelection =
	| { source: "default" }
	| { source: "image"; image: string }
	| { source: "provision"; packages: string[] };

const PROVISION_KEYS = ["packages", "imagePolicy"];
// Alpine package names as apk accepts them: no version constraints (`=`), repository suffixes (`@`), or flags.
const PACKAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const PACKAGE_NAME_MESSAGE = 'must be an Alpine package name such as "build-base" or "python3-dev"';
// Gondolin resolves a selector relative to the working directory when it names an existing directory, so a
// relative path here would let the project decide which guest system boots. Only the store's selectors
// qualify: a build id, or a name with an optional tag.
const IMAGE_SELECTOR_PATTERN =
	/^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$|^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const IMAGE_FORM_MESSAGE =
	'image must be an absolute directory path, start with ~/, or be a Gondolin image selector (name, name:tag, or build id) without "/"';

const BUILD_LOG_TAIL_LINES = 30;
const METADATA_FILENAME = "ironbox.json";
const LOG_TAIL_LINES = 15;

export async function loadImageSelection(config: object): Promise<ImageSelection> {
	const image: unknown = "image" in config ? config.image : undefined;
	const provision: unknown = "provision" in config ? config.provision : undefined;
	if (image !== undefined && provision !== undefined) {
		throw new Error(
			"image and provision cannot be combined: image selects an existing image, provision builds one from packages",
		);
	}
	if (image !== undefined) return { source: "image", image: await checkImage(image) };
	if (provision === undefined) return { source: "default" };
	if (typeof provision !== "object" || provision === null || Array.isArray(provision)) {
		throw new Error("provision must be an object with a packages array");
	}
	const unsupported = Object.keys(provision).find((key) => !PROVISION_KEYS.includes(key));
	if (unsupported) throw new Error(`provision has an unsupported key: ${unsupported}`);
	const { packages, imagePolicy } = provision as Record<string, unknown>;
	if (!Array.isArray(packages) || packages.length === 0) {
		throw new Error("provision.packages must be a non-empty array of Alpine package names");
	}
	for (const [index, entry] of packages.entries()) {
		if (typeof entry !== "string" || !PACKAGE_NAME_PATTERN.test(entry)) {
			throw new Error(`provision.packages[${index}] ${PACKAGE_NAME_MESSAGE}`);
		}
	}
	if (imagePolicy !== undefined && imagePolicy !== "build-if-missing") {
		throw new Error('provision.imagePolicy must be "build-if-missing"');
	}
	// The declared set identifies the image; neither order nor repetitions change what gets installed.
	return { source: "provision", packages: [...new Set(packages as string[])].sort() };
}

async function checkImage(input: unknown): Promise<string> {
	if (typeof input !== "string" || !input.trim() || /\p{Cc}/u.test(input)) throw new Error(IMAGE_FORM_MESSAGE);
	const value = input.trim();
	if (!value.startsWith("/") && !value.startsWith("~/")) {
		if (!IMAGE_SELECTOR_PATTERN.test(value)) throw new Error(IMAGE_FORM_MESSAGE);
		return value;
	}
	const directory = path.resolve(value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value);
	const info = await stat(directory).catch(() => undefined);
	if (!info) throw new Error(`image directory does not exist: ${value}`);
	if (!info.isDirectory()) throw new Error(`image is not a directory: ${value}`);
	loadGuestAssets(directory);
	return directory;
}

export type ProvisionTarget = {
	arch: Architecture;
	gondolinVersion: string;
};

export type ImageBuilder = {
	buildAssets(config: BuildConfig, options: BuildOptions, onLine: (line: string) => void): Promise<BuildResult>;
	verifyAssets(assetDir: string): boolean;
};

export function captureBuildOutput(
	build: (config: BuildConfig, options: BuildOptions) => Promise<BuildResult>,
): (config: BuildConfig, options: BuildOptions, onLine: (line: string) => void) => Promise<BuildResult> {
	return async (config, options, onLine) => {
		const original = process.stderr.write;
		let pending = "";
		process.stderr.write = ((chunk: unknown, encoding?: unknown) => {
			pending += decode(chunk, encoding);
			for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
				onLine(pending.slice(0, end));
				pending = pending.slice(end + 1);
			}
			return true;
		}) as typeof process.stderr.write;
		try {
			return await build(config, options);
		} finally {
			process.stderr.write = original;
			if (pending) onLine(pending);
		}
	};
}

function decode(chunk: unknown, encoding: unknown): string {
	if (typeof chunk === "string") {
		return typeof encoding === "string" && encoding !== "utf8" && encoding !== "utf-8"
			? Buffer.from(chunk, encoding as BufferEncoding).toString("utf8")
			: chunk;
	}
	return Buffer.from(chunk as Uint8Array).toString("utf8");
}

const gondolinBuilder: ImageBuilder = { buildAssets: captureBuildOutput(buildAssets), verifyAssets };

export type PreparedImage = {
	imagePath: string;
	cacheKey: string;
	status: "built" | "rebuilt" | "reused";
	packages: string[];
	buildId?: string;
	builtAt: string;
	logPath: string;
};

export type ImageOutcome =
	/** Every declared package was found in the booted guest; `image.status` says whether the cache or a build provided it. */
	| { status: "ready"; image: PreparedImage }
	/** The guest booted from it lacked `missing`, so the image is removed from the cache; `error` ends the boot. */
	| { status: "missing"; image: PreparedImage; missing: readonly string[]; error: ProvisionedPackagesMissingError }
	/** Nothing was built; `logPath` keeps what Gondolin reported, and `error` ends the boot. */
	| { status: "failed"; logPath: string; error: ImageBuildError };

export type ImageToBoot =
	| {
			prepared: false;
			/** `sandbox.imagePath`; `undefined` boots Gondolin's default image. */
			imagePath: string | undefined;
	  }
	| {
			prepared: true;
			imagePath: string;
			/** Confirms the image in the `guest` booted from it; see `ImageOutcome`. */
			confirm(guest: ProvisionedGuest): Promise<ImageOutcome>;
	  };

/** What a Session decides each time it selects an image: whether to rebuild, and where its reporting goes. */
export type SelectImageOptions = {
	force?: boolean;
	onProgress?: (line: string) => void;
	/** Another Pi session holds the build lock for this image. */
	onLocked?: (holder: { pid: number }) => void;
};

export type SelectImage = (selection: ImageSelection, options: SelectImageOptions) => Promise<ImageToBoot>;

export type PrepareImageOptions = SelectImageOptions & {
	cacheDir: string;
	target?: ProvisionTarget;
	builder?: ImageBuilder;
	lockWaitMs?: number;
};

export class ImageBuildError extends Error {
	readonly logPath: string;

	constructor(message: string, logPath: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ImageBuildError";
		this.logPath = logPath;
	}
}

export function detectProvisionTarget(): ProvisionTarget {
	return { arch: getDefaultArch(), gondolinVersion: getAssetVersion() };
}

export function imageCacheDirectory(): string {
	return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "pi-ironbox");
}

export type ProvisionedGuest = {
	readFile(filePath: string, options: { encoding: BufferEncoding }): Promise<string>;
};

// Alpine's record of what is installed: one block per package, `P:` its name and `p:` the names it provides.
const APK_INSTALLED_DB = "/lib/apk/db/installed";

export class ProvisionedPackagesMissingError extends Error {
	readonly missing: string[];

	constructor(missing: string[]) {
		super(
			`The prepared image does not contain ${missing.map((name) => `"${name}"`).join(", ")}. Gondolin's builder skips packages it cannot resolve; check the names at https://pkgs.alpinelinux.org/packages`,
		);
		this.name = "ProvisionedPackagesMissingError";
		this.missing = missing;
	}
}

async function verifyProvisionedPackages(guest: ProvisionedGuest, packages: readonly string[]): Promise<void> {
	if (packages.length === 0) return;
	let installed: string;
	try {
		installed = await guest.readFile(APK_INSTALLED_DB, { encoding: "utf8" });
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not read the guest's package database to check for [${packages.join(", ")}]: ${cause}`, {
			cause: error,
		});
	}
	const present = installedAndProvided(installed);
	const missing = packages.filter((name) => !present.has(name)).sort();
	if (missing.length > 0) throw new ProvisionedPackagesMissingError(missing);
}

function installedAndProvided(installed: string): Set<string> {
	const names = new Set<string>();
	for (const line of installed.split("\n")) {
		if (line.startsWith("P:")) {
			names.add(line.slice(2));
		} else if (line.startsWith("p:")) {
			for (const token of line.slice(2).split(" ")) {
				if (token) names.add(token.split("=")[0]);
			}
		}
	}
	return names;
}

export async function selectImage(selection: ImageSelection, options: PrepareImageOptions): Promise<ImageToBoot> {
	switch (selection.source) {
		case "default":
			return { prepared: false, imagePath: undefined };
		case "image":
			return { prepared: false, imagePath: selection.image };
		case "provision": {
			const image = await prepareImage(selection.packages, options);
			return { prepared: true, imagePath: image.imagePath, confirm: (guest) => confirmImage(image, guest) };
		}
	}
}

export function gondolinSelectImage(selection: ImageSelection, options: SelectImageOptions): Promise<ImageToBoot> {
	return selectImage(selection, { ...options, cacheDir: imageCacheDirectory() });
}

async function confirmImage(image: PreparedImage, guest: ProvisionedGuest): Promise<ImageOutcome> {
	try {
		await verifyProvisionedPackages(guest, image.packages);
	} catch (error) {
		if (!(error instanceof ProvisionedPackagesMissingError)) throw error;
		await rm(image.imagePath, { recursive: true, force: true });
		return { status: "missing", image, missing: error.missing, error };
	}
	return { status: "ready", image };
}

export function buildLogPath(outcome: ImageOutcome): string {
	return outcome.status === "failed" ? outcome.logPath : outcome.image.logPath;
}

export async function readBuildLog(outcome: ImageOutcome, lines = BUILD_LOG_TAIL_LINES): Promise<string[] | undefined> {
	const log = await readFile(buildLogPath(outcome), "utf8").catch(() => undefined);
	return log === undefined ? undefined : tailLines(log, lines);
}

function tailLines(text: string, lines: number): string[] {
	return text.trimEnd().split("\n").slice(-lines);
}

type ImagePlan = {
	target: ProvisionTarget;
	declared: string[];
	config: BuildConfig;
	cacheKey: string;
	imagePath: string;
	stagingDir: string;
	replacedDir: string;
	lockPath: string;
	logPath: string;
};

async function prepareImage(packages: readonly string[], options: PrepareImageOptions): Promise<PreparedImage> {
	const target = options.target ?? detectProvisionTarget();
	const declared = [...new Set(packages)].sort();
	const config = resolveBuildConfig(target, declared);
	const cacheKey = computeCacheKey(target, config);
	const stagingDir = path.join(options.cacheDir, "staging", `${cacheKey}.${process.pid}-${randomUUID().slice(0, 8)}`);
	const plan: ImagePlan = {
		target,
		declared,
		config,
		cacheKey,
		imagePath: path.join(options.cacheDir, "images", cacheKey),
		stagingDir,
		replacedDir: `${stagingDir}.replaced`,
		lockPath: path.join(options.cacheDir, "locks", `${cacheKey}.lock`),
		logPath: path.join(options.cacheDir, "logs", `${cacheKey}.log`),
	};

	// A cached image was published only after verification, so a complete directory is a valid hit.
	if (!options.force) {
		const cached = await cachedImage(plan);
		if (cached) return cached;
	}

	// Pi sessions in other processes share the cache; the lock leaves one build per image at a time.
	return withFileLock(
		plan.lockPath,
		{
			activity: `building the Gondolin image for packages [${declared.join(", ")}]`,
			onLocked: (holder) => options.onLocked?.({ pid: holder.pid }),
			waitMs: options.lockWaitMs,
		},
		async () => {
			// Whoever held the lock may have published this image in the meantime.
			if (!options.force) {
				const cached = await cachedImage(plan);
				if (cached) return cached;
			}
			return buildAndPublish(plan, options);
		},
	);
}

/** Build into the staging directory, verify, and swap the result in as the cached image. */
async function buildAndPublish(plan: ImagePlan, options: PrepareImageOptions): Promise<PreparedImage> {
	const { target, declared, config, cacheKey, imagePath, stagingDir, replacedDir, logPath } = plan;
	const builder = options.builder ?? gondolinBuilder;
	// Holding the lock means no other process is building this image, so anything staged for it was abandoned.
	await removeStagedBuilds(plan);
	// A rebuild moves the cached image aside first, so the cache never holds a half-replaced directory.
	let replacing = false;
	let builtAt = "";
	try {
		// Gondolin reports progress on stderr only; its builder hands those lines over as they complete.
		const { manifest } = await withBuildLog(logPath, options.onProgress, (onLine) =>
			builder.buildAssets(config, { outputDir: stagingDir, verbose: true }, onLine),
		);
		builtAt = new Date().toISOString();
		if (!builder.verifyAssets(stagingDir)) {
			throw new Error("Gondolin built the image, but its assets do not match the manifest checksums");
		}
		await writeFile(
			path.join(stagingDir, METADATA_FILENAME),
			JSON.stringify({
				version: 1,
				cacheKey,
				arch: target.arch,
				gondolinVersion: target.gondolinVersion,
				packages: declared,
				builtAt,
				buildId: manifest.buildId,
			} satisfies ImageMetadata),
		);
		await mkdir(path.dirname(imagePath), { recursive: true });
		replacing = await rename(imagePath, replacedDir).then(
			() => true,
			() => false,
		);
		await rename(stagingDir, imagePath);
		return {
			imagePath,
			cacheKey,
			status: replacing ? "rebuilt" : "built",
			packages: declared,
			buildId: manifest.buildId,
			builtAt,
			logPath,
		};
	} catch (error) {
		// The new image could not be published: put the cached one back rather than lose it.
		if (replacing) await rename(replacedDir, imagePath).catch(() => {});
		const cause = error instanceof Error ? error.message : String(error);
		throw new ImageBuildError(
			`Could not build the Gondolin image for packages [${declared.join(", ")}]: ${cause}${await tail(logPath)}\nBuild log: ${logPath}`,
			logPath,
			{ cause: error },
		);
	} finally {
		// After a successful rename nothing is left; otherwise no partial build outlives the failure.
		await rm(stagingDir, { recursive: true, force: true });
		await rm(replacedDir, { recursive: true, force: true });
	}
}

async function removeStagedBuilds(plan: ImagePlan): Promise<void> {
	const staging = path.dirname(plan.stagingDir);
	const abandoned = await readdir(staging).catch(() => [] as string[]);
	for (const entry of abandoned) {
		if (!entry.startsWith(`${plan.cacheKey}.`)) continue;
		const directory = path.join(staging, entry);
		if (directory !== plan.stagingDir) await rm(directory, { recursive: true, force: true });
	}
}

async function withBuildLog<T>(
	logPath: string,
	report: ((line: string) => void) | undefined,
	build: (onLine: (line: string) => void) => Promise<T>,
): Promise<T> {
	await mkdir(path.dirname(logPath), { recursive: true });
	const log = await open(logPath, "w");
	// Writes to one handle may complete out of order, so each line waits for the one before it.
	let writes: Promise<unknown> = Promise.resolve();
	const onLine = (line: string) => {
		writes = writes.then(() => log.write(`${line}\n`));
		report?.(line);
	};
	try {
		return await build(onLine);
	} finally {
		try {
			await writes;
		} finally {
			await log.close();
		}
	}
}

async function tail(logPath: string): Promise<string> {
	const lines = await readFile(logPath, "utf8")
		.then((content) => tailLines(content, LOG_TAIL_LINES))
		.catch(() => []);
	return lines.length ? `\nLast log lines:\n${lines.map((line) => `  ${line}`).join("\n")}` : "";
}

async function cachedImage(plan: ImagePlan): Promise<PreparedImage | undefined> {
	const { imagePath, declared, logPath } = plan;
	if (!isCompleteImage(imagePath)) return undefined;
	const metadata = await readMetadata(imagePath);
	const manifest = loadAssetManifest(imagePath);
	return {
		imagePath,
		cacheKey: plan.cacheKey,
		status: "reused",
		packages: declared,
		buildId: metadata?.buildId ?? manifest?.buildId,
		builtAt: metadata?.builtAt ?? manifest?.buildTime ?? "",
		logPath,
	};
}

function isCompleteImage(directory: string): boolean {
	if (!loadAssetManifest(directory)) return false;
	try {
		loadGuestAssets(directory);
		return true;
	} catch {
		return false;
	}
}

async function readMetadata(directory: string): Promise<ImageMetadata | undefined> {
	try {
		return JSON.parse(await readFile(path.join(directory, METADATA_FILENAME), "utf8")) as ImageMetadata;
	} catch {
		return undefined;
	}
}

type ImageMetadata = {
	version: 1;
	cacheKey: string;
	arch: Architecture;
	gondolinVersion: string;
	packages: string[];
	builtAt: string;
	buildId?: string;
};

function resolveBuildConfig(target: ProvisionTarget, packages: readonly string[]): BuildConfig {
	const config = getDefaultBuildConfig();
	const alpine = config.alpine;
	if (!alpine) throw new Error("Gondolin's default build configuration has no Alpine settings");
	const defaults = alpine.rootfsPackages ?? [];
	return {
		...config,
		arch: target.arch,
		alpine: { ...alpine, rootfsPackages: [...defaults, ...packages.filter((name) => !defaults.includes(name))] },
	};
}

function computeCacheKey(target: ProvisionTarget, config: BuildConfig): string {
	return createHash("sha256").update(JSON.stringify({ target, config }, sortedKeys)).digest("hex");
}

/** A `JSON.stringify` replacer that sorts object keys, so that the same data always has the same text. */
export function sortedKeys(_key: string, value: unknown): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
}
