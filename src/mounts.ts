// Load the global Gondolin configuration and build writable and read-only host mounts.

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ReadonlyProvider, RealFSProvider, type VirtualProvider } from "@earendil-works/gondolin";
import { type ImageSelection, loadImageSelection } from "./provisioning.ts";

export const GUEST_WORKSPACE = "/workspace";

/** Guest directory with one read-only VFS mount per overlay lower layer. */
export const OVERLAY_LOWER_ROOT = "/run/pi-ironbox/lower";
/** Guest directory with the ephemeral upper layers and OverlayFS work directories. */
export const OVERLAY_STATE_ROOT = "/var/lib/pi-ironbox/overlays";

// Gondolin registers these VFS mounts for every VM; `vm.fs` routes their paths to host providers.
const GONDOLIN_VFS_MOUNTS = ["/data", "/etc/gondolin"];
// Mounting over these would hide the guest system itself. Deeper paths below them stay allowed.
const CRITICAL_GUEST_PATHS = [
	"/bin",
	"/boot",
	"/dev",
	"/etc",
	"/lib",
	"/lib64",
	"/proc",
	"/run",
	"/sbin",
	"/sys",
	"/tmp",
	"/usr",
	"/var",
];
// Configuration keys below `gondolin.json`; anything else is refused rather than ignored.
const CONFIG_KEYS = ["readOnlyPaths", "rootfsSize", "overlays", "image", "provision", "keepVmAlive"];
const OVERLAY_KEYS = ["name", "lowerPaths", "guestPath"];
// The name becomes a guest path segment and part of a comma-separated mount option.
const OVERLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type OverlayLowerLayer = {
	/** Resolved host directory exposed as a read-only lower layer. */
	hostPath: string;
	/** Internal guest mount point that exposes the host directory to the overlay. */
	mountPath: string;
};

/** Internal guest layout of one configured overlay. */
export type OverlayPlan = {
	/** Unique configured identifier; also names the internal directories. */
	name: string;
	/** Lower layers in precedence order: the first entry wins. */
	lowerLayers: OverlayLowerLayer[];
	/** Guest path exposing the writable merged view. */
	guestPath: string;
	/** Ephemeral writable layer on the guest root disk. */
	upperDir: string;
	/** OverlayFS work directory on the guest root disk. */
	workDir: string;
};

export type GondolinMounts = {
	mounts: Record<string, VirtualProvider>;
	readOnlyPaths: string[];
	rootfsSize: string;
	overlays: OverlayPlan[];
	image: ImageSelection;
	/** Whether Pi processes in the workspace share one VM instead of booting one each; see peers.ts. */
	keepVmAlive: boolean;
};

/** Load extra read-only directories and overlays; a missing configuration keeps the workspace-only default. */
export async function loadGondolinMounts(localCwd: string, configPath: string): Promise<GondolinMounts> {
	// The workspace is writable; every mount the configuration adds is read-only.
	const mounts: Record<string, VirtualProvider> = {
		[GUEST_WORKSPACE]: new RealFSProvider(localCwd),
	};
	const content = await readConfiguration(configPath);
	if (content === undefined)
		return {
			mounts,
			readOnlyPaths: [],
			rootfsSize: "8G",
			overlays: [],
			image: { source: "default" },
			keepVmAlive: false,
		};
	try {
		// Trust boundary: this JSON is user-authored configuration.
		return await planMounts(JSON.parse(content), localCwd, mounts);
	} catch (error) {
		throw new Error(`Invalid Gondolin configuration ${configPath}: ${String(error)}`, { cause: error });
	}
}

async function readConfiguration(configPath: string): Promise<string | undefined> {
	try {
		return await readFile(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Could not read Gondolin configuration ${configPath}`, { cause: error });
	}
}

/**
 * The plan for parsed configuration, registering every mount but the workspace's in `mounts`. Sections are
 * checked in a fixed order so that a configuration with several problems reports the same first one.
 */
async function planMounts(
	config: unknown,
	localCwd: string,
	mounts: Record<string, VirtualProvider>,
): Promise<GondolinMounts> {
	const settings = loadSettings(config);
	const rootfsSize = loadRootfsSize(settings);
	const image = await loadImageSelection(settings);
	const readOnlyPaths = await loadReadOnlyPaths(settings, localCwd, mounts);
	const overlays = await loadOverlays(settings, readOnlyPaths);
	const keepVmAlive = loadKeepVmAlive(settings);
	// Only the internal lower path is registered; the merged target must be resolved by the guest
	// so that file tools and shell commands observe the same overlay.
	for (const { lowerLayers } of overlays) {
		for (const layer of lowerLayers) {
			mounts[layer.mountPath] = new ReadonlyProvider(new RealFSProvider(layer.hostPath));
		}
	}
	return { mounts, readOnlyPaths, rootfsSize, overlays, image, keepVmAlive };
}

/** The parsed configuration as an object with only supported keys. */
function loadSettings(input: unknown): object {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new Error("Expected an object with a readOnlyPaths array");
	}
	if (Object.keys(input).some((key) => !CONFIG_KEYS.includes(key))) {
		throw new Error(`Only ${CONFIG_KEYS.slice(0, -1).join(", ")} and ${CONFIG_KEYS.at(-1)} are supported`);
	}
	return input;
}

/** The root disk size, 8G when not configured. */
function loadRootfsSize(settings: object): string {
	const rootfsSize: unknown = "rootfsSize" in settings ? settings.rootfsSize : "8G";
	if (typeof rootfsSize !== "string" || !/^[1-9]\d*[KMGT]?$/i.test(rootfsSize)) {
		throw new Error('rootfsSize must be a positive integer byte count or a size with K/M/G/T suffix, such as "8G"');
	}
	return rootfsSize;
}

/** Whether Pi processes of the workspace share one VM, off when not configured. */
function loadKeepVmAlive(settings: object): boolean {
	const input: unknown = "keepVmAlive" in settings ? settings.keepVmAlive : false;
	if (typeof input !== "boolean") throw new Error("keepVmAlive must be a boolean");
	return input;
}

/** Registers a read-only mount for each configured directory and returns their guest paths. */
async function loadReadOnlyPaths(
	settings: object,
	localCwd: string,
	mounts: Record<string, VirtualProvider>,
): Promise<string[]> {
	const inputs: unknown = "readOnlyPaths" in settings ? settings.readOnlyPaths : [];
	if (!Array.isArray(inputs)) throw new Error("readOnlyPaths must be an array of directory paths");
	const workspaceRoot = await realpath(localCwd);
	const mounted = new Set<string>();
	for (const input of inputs) {
		const { guestPath, hostRoot } = await loadReadOnlyDirectory(input, workspaceRoot);
		// A directory listed again keeps its first mount.
		if (mounted.has(guestPath)) continue;
		mounted.add(guestPath);
		mounts[guestPath] = new ReadonlyProvider(new RealFSProvider(hostRoot));
	}
	return [...mounted];
}

async function loadReadOnlyDirectory(
	input: unknown,
	workspaceRoot: string,
): Promise<{ guestPath: string; hostRoot: string }> {
	if (typeof input !== "string" || !input.trim()) {
		throw new Error("Each readOnlyPaths entry must be a non-empty string");
	}
	const expanded = expandHome(input);
	if (!path.isAbsolute(expanded)) throw new Error(`Directory path must be absolute or start with ~/: ${input}`);
	const hostPath = path.resolve(expanded);
	// A read-only mount keeps its host path in the guest, so conflicts are refused before the host filesystem
	// is consulted.
	const guestPath = hostPath.split(path.sep).join("/");
	refuseConflictingMount(guestPath, input);
	const hostRoot = await realpath(hostPath);
	if (!(await stat(hostRoot)).isDirectory()) throw new Error(`Not a directory: ${input}`);
	// Parent mounts stay read-only at their own paths; only /workspace grants writes to the project.
	if (isInsidePath(workspaceRoot, hostRoot)) {
		throw new Error(`Read-only directory overlaps the writable workspace: ${input}`);
	}
	return { guestPath, hostRoot };
}

/** A read-only mount sits at its host path in the guest, so it must not cover the workspace or Ironbox's storage. */
function refuseConflictingMount(guestPath: string, input: string): void {
	if (pathsOverlap(GUEST_WORKSPACE, guestPath)) {
		throw new Error(`Mount conflicts with ${GUEST_WORKSPACE}: ${input}`);
	}
	if (guestPathsOverlap(guestPath, OVERLAY_LOWER_ROOT) || guestPathsOverlap(guestPath, OVERLAY_STATE_ROOT)) {
		throw new Error(`Mount conflicts with Ironbox's internal overlay storage: ${input}`);
	}
}

async function loadOverlays(settings: object, readOnlyPaths: readonly string[]): Promise<OverlayPlan[]> {
	const input: unknown = "overlays" in settings ? settings.overlays : [];
	if (!Array.isArray(input)) throw new Error("overlays must be an array of overlay objects");
	const overlays: OverlayPlan[] = [];
	const names = new Set<string>();
	for (const [index, entry] of input.entries()) {
		const fields = loadOverlayEntry(entry, index);
		const name = loadOverlayName(fields.name, index, names);
		names.add(name);
		const lowerLayers = await loadLowerLayers(fields.lowerPaths, name);
		const guestPath = loadGuestPath(fields.guestPath, name, readOnlyPaths, overlays);
		overlays.push({
			name,
			lowerLayers,
			guestPath,
			upperDir: path.posix.join(OVERLAY_STATE_ROOT, name, "upper"),
			workDir: path.posix.join(OVERLAY_STATE_ROOT, name, "work"),
		});
	}
	return overlays;
}

function loadOverlayEntry(entry: unknown, index: number): Record<string, unknown> {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		throw new Error(`overlays[${index}] must be an object with name, lowerPaths, and guestPath`);
	}
	const unsupported = Object.keys(entry).find((key) => !OVERLAY_KEYS.includes(key));
	if (unsupported) throw new Error(`overlays[${index}] has an unsupported key: ${unsupported}`);
	return entry as Record<string, unknown>;
}

/** The overlay's name: a safe path segment, and one no earlier overlay uses. */
function loadOverlayName(input: unknown, index: number, names: ReadonlySet<string>): string {
	if (typeof input !== "string" || !OVERLAY_NAME_PATTERN.test(input)) {
		throw new Error(
			`overlays[${index}].name must be 1-64 characters of letters, digits, ".", "-", or "_" starting with a letter or digit: ${JSON.stringify(input)}`,
		);
	}
	if (names.has(input)) throw new Error(`overlays[${index}]: Duplicate overlay name "${input}"`);
	return input;
}

async function loadLowerLayers(input: unknown, name: string): Promise<OverlayLowerLayer[]> {
	const context = `Overlay "${name}":`;
	if (!Array.isArray(input) || input.length === 0) {
		throw new Error(`${context} lowerPaths must be a non-empty array of directory paths`);
	}
	const lowerLayers: OverlayLowerLayer[] = [];
	for (const entry of input) {
		const hostPath = await loadLowerDirectory(entry, context);
		// The first occurrence wins; repeating a directory would only shadow itself.
		if (lowerLayers.some((layer) => layer.hostPath === hostPath)) continue;
		lowerLayers.push({ hostPath, mountPath: path.posix.join(OVERLAY_LOWER_ROOT, name, String(lowerLayers.length)) });
	}
	return lowerLayers;
}

/** One lowerPaths entry as the canonical host directory it names; errors carry the overlay's context. */
async function loadLowerDirectory(entry: unknown, context: string): Promise<string> {
	if (typeof entry !== "string" || !entry.trim()) {
		throw new Error(`${context} lowerPaths entries must be a non-empty string`);
	}
	const expanded = expandHome(entry);
	if (!path.isAbsolute(expanded)) {
		throw new Error(`${context} Directory path must be absolute or start with ~/: ${entry}`);
	}
	let hostPath: string;
	try {
		hostPath = await realpath(path.resolve(expanded));
	} catch (error) {
		throw new Error(`${context} Could not resolve directory ${entry}: ${(error as Error).message}`);
	}
	if (!(await stat(hostPath)).isDirectory()) throw new Error(`${context} Not a directory: ${entry}`);
	return hostPath;
}

function loadGuestPath(
	input: unknown,
	name: string,
	readOnlyPaths: readonly string[],
	overlays: readonly OverlayPlan[],
): string {
	const context = `Overlay "${name}":`;
	if (typeof input !== "string" || !input.startsWith("/")) {
		throw new Error(`${context} guestPath must be an absolute guest path: ${JSON.stringify(input)}`);
	}
	const guestPath = normalizeTarget(input, context);
	refuseReservedTarget(guestPath, input, context);
	// `vm.fs` routes these to host providers, so an overlay there would differ between tools and shell.
	const existing = [
		...readOnlyPaths.map((mount) => ({ mount, kind: "read-only mount" })),
		...GONDOLIN_VFS_MOUNTS.map((mount) => ({ mount, kind: "Gondolin mount" })),
	];
	const overlap = existing.find(({ mount }) => guestPathsOverlap(guestPath, mount));
	if (overlap) throw new Error(`${context} target overlaps the ${overlap.kind} ${overlap.mount}: ${input}`);
	const other = overlays.find((overlay) => guestPathsOverlap(overlay.guestPath, guestPath));
	if (other) throw new Error(`${context} target overlaps overlay "${other.name}" (${other.guestPath}): ${input}`);
	return guestPath;
}

/**
 * The target as a normalized guest path. Normalization keeps a trailing slash, which would make the target
 * differ from its mount point, so it goes.
 */
function normalizeTarget(input: string, context: string): string {
	if (/\p{Cc}/u.test(input)) {
		throw new Error(`${context} guestPath must not contain control characters: ${JSON.stringify(input)}`);
	}
	return path.posix.normalize(input).replace(/\/+$/, "") || "/";
}

/** A target must not hide the guest system, Ironbox's internal guest storage, or the workspace. */
function refuseReservedTarget(guestPath: string, input: string, context: string): void {
	if (CRITICAL_GUEST_PATHS.some((critical) => containsGuestPath(guestPath, critical))) {
		throw new Error(`${context} target shadows a critical guest system location: ${input}`);
	}
	if (guestPathsOverlap(guestPath, OVERLAY_LOWER_ROOT) || guestPathsOverlap(guestPath, OVERLAY_STATE_ROOT)) {
		throw new Error(`${context} target overlaps Ironbox's internal guest storage: ${input}`);
	}
	if (guestPathsOverlap(guestPath, GUEST_WORKSPACE)) {
		throw new Error(`${context} target conflicts with ${GUEST_WORKSPACE}: ${input}`);
	}
}

function pathsOverlap(left: string, right: string): boolean {
	return isInsidePath(left, right) || isInsidePath(right, left);
}

function isInsidePath(root: string, value: string): boolean {
	const relative = path.relative(root, value);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function guestPathsOverlap(left: string, right: string): boolean {
	return containsGuestPath(left, right) || containsGuestPath(right, left);
}

/** Whether `child` is `root` itself or located below it, for absolute guest paths. */
function containsGuestPath(root: string, child: string): boolean {
	const relative = path.posix.relative(root, child);
	return relative === "" || (relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative));
}

/** A configured host path with a leading `~/` expanded to the home directory. */
function expandHome(input: string): string {
	return input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
}
