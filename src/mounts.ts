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
const CONFIG_KEYS = ["readOnlyPaths", "rootfsSize", "overlays", "image", "provision"];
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
};

/** Load extra read-only directories and overlays; a missing configuration keeps the workspace-only default. */
export async function loadGondolinMounts(localCwd: string, configPath: string): Promise<GondolinMounts> {
	const mounts: Record<string, VirtualProvider> = {
		[GUEST_WORKSPACE]: new RealFSProvider(localCwd),
	};
	let content: string;
	try {
		content = await readFile(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { mounts, readOnlyPaths: [], rootfsSize: "8G", overlays: [], image: { source: "default" } };
		}
		throw new Error(`Could not read Gondolin configuration ${configPath}`, { cause: error });
	}

	try {
		// Trust boundary: this JSON is user-authored configuration.
		const config: unknown = JSON.parse(content);
		if (typeof config !== "object" || config === null || Array.isArray(config)) {
			throw new Error("Expected an object with a readOnlyPaths array");
		}
		if (Object.keys(config).some((key) => !CONFIG_KEYS.includes(key))) {
			throw new Error(`Only ${CONFIG_KEYS.slice(0, -1).join(", ")} and ${CONFIG_KEYS.at(-1)} are supported`);
		}
		const rootfsSize: unknown = "rootfsSize" in config ? config.rootfsSize : "8G";
		if (typeof rootfsSize !== "string" || !/^[1-9]\d*[KMGT]?$/i.test(rootfsSize)) {
			throw new Error('rootfsSize must be a positive integer byte count or a size with K/M/G/T suffix, such as "8G"');
		}
		const image = await loadImageSelection(config);
		const paths: unknown = "readOnlyPaths" in config ? config.readOnlyPaths : [];
		if (!Array.isArray(paths)) throw new Error("readOnlyPaths must be an array of directory paths");

		const readOnlyPaths: string[] = [];
		const workspaceRoot = await realpath(localCwd);
		for (const input of paths) {
			if (typeof input !== "string" || !input.trim()) {
				throw new Error("Each readOnlyPaths entry must be a non-empty string");
			}
			const expanded = input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
			if (!path.isAbsolute(expanded)) throw new Error(`Directory path must be absolute or start with ~/: ${input}`);
			const hostPath = path.resolve(expanded);
			const guestPath = hostPath.split(path.sep).join("/");
			if (pathsOverlap(GUEST_WORKSPACE, guestPath)) {
				throw new Error(`Mount conflicts with ${GUEST_WORKSPACE}: ${input}`);
			}
			if (guestPathsOverlap(guestPath, OVERLAY_LOWER_ROOT) || guestPathsOverlap(guestPath, OVERLAY_STATE_ROOT)) {
				throw new Error(`Mount conflicts with Ironbox's internal overlay storage: ${input}`);
			}
			const hostRoot = await realpath(hostPath);
			if (!(await stat(hostRoot)).isDirectory()) throw new Error(`Not a directory: ${input}`);
			// Parent mounts stay read-only at their own paths; only /workspace grants writes to the project.
			if (isInsidePath(workspaceRoot, hostRoot)) {
				throw new Error(`Read-only directory overlaps the writable workspace: ${input}`);
			}
			if (readOnlyPaths.includes(guestPath)) continue;
			mounts[guestPath] = new ReadonlyProvider(new RealFSProvider(hostRoot));
			readOnlyPaths.push(guestPath);
		}

		const overlays = await loadOverlays(config, readOnlyPaths);
		for (const overlay of overlays) {
			for (const layer of overlay.lowerLayers) {
				// Only the internal lower path is registered; the merged target must be resolved by the guest
				// so that file tools and shell commands observe the same overlay.
				mounts[layer.mountPath] = new ReadonlyProvider(new RealFSProvider(layer.hostPath));
			}
		}
		return { mounts, readOnlyPaths, rootfsSize, overlays, image };
	} catch (error) {
		throw new Error(`Invalid Gondolin configuration ${configPath}: ${String(error)}`, { cause: error });
	}
}

async function loadOverlays(config: object, readOnlyPaths: readonly string[]): Promise<OverlayPlan[]> {
	const input: unknown = "overlays" in config ? config.overlays : [];
	if (!Array.isArray(input)) throw new Error("overlays must be an array of overlay objects");
	if (input.length === 0) return [];

	const overlays: OverlayPlan[] = [];
	const names = new Set<string>();
	for (const [index, entry] of input.entries()) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			throw new Error(`overlays[${index}] must be an object with name, lowerPaths, and guestPath`);
		}
		const unsupported = Object.keys(entry).find((key) => !OVERLAY_KEYS.includes(key));
		if (unsupported) throw new Error(`overlays[${index}] has an unsupported key: ${unsupported}`);
		const { name, lowerPaths, guestPath } = entry as Record<string, unknown>;

		if (typeof name !== "string" || !OVERLAY_NAME_PATTERN.test(name)) {
			throw new Error(
				`overlays[${index}].name must be 1-64 characters of letters, digits, ".", "-", or "_" starting with a letter or digit: ${JSON.stringify(name)}`,
			);
		}
		if (names.has(name)) throw new Error(`overlays[${index}]: Duplicate overlay name "${name}"`);
		names.add(name);

		const lowerLayers = await loadLowerLayers(lowerPaths, name);
		const target = loadGuestPath(guestPath, name, readOnlyPaths, overlays);
		overlays.push({
			name,
			lowerLayers,
			guestPath: target,
			upperDir: path.posix.join(OVERLAY_STATE_ROOT, name, "upper"),
			workDir: path.posix.join(OVERLAY_STATE_ROOT, name, "work"),
		});
	}
	return overlays;
}

async function loadLowerLayers(input: unknown, name: string): Promise<OverlayLowerLayer[]> {
	const context = `Overlay "${name}":`;
	if (!Array.isArray(input) || input.length === 0) {
		throw new Error(`${context} lowerPaths must be a non-empty array of directory paths`);
	}
	const lowerLayers: OverlayLowerLayer[] = [];
	for (const entry of input) {
		if (typeof entry !== "string" || !entry.trim()) {
			throw new Error(`${context} lowerPaths entries must be a non-empty string`);
		}
		const expanded = entry.startsWith("~/") ? path.join(homedir(), entry.slice(2)) : entry;
		if (!path.isAbsolute(expanded))
			throw new Error(`${context} Directory path must be absolute or start with ~/: ${entry}`);
		let hostPath: string;
		try {
			hostPath = await realpath(path.resolve(expanded));
		} catch (error) {
			throw new Error(`${context} Could not resolve directory ${entry}: ${(error as Error).message}`);
		}
		if (!(await stat(hostPath)).isDirectory()) throw new Error(`${context} Not a directory: ${entry}`);
		// The first occurrence wins; repeating a directory would only shadow itself.
		if (lowerLayers.some((layer) => layer.hostPath === hostPath)) continue;
		lowerLayers.push({ hostPath, mountPath: path.posix.join(OVERLAY_LOWER_ROOT, name, String(lowerLayers.length)) });
	}
	return lowerLayers;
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
	if (/\p{Cc}/u.test(input)) {
		throw new Error(`${context} guestPath must not contain control characters: ${JSON.stringify(input)}`);
	}
	// Normalization keeps a trailing slash, which would make the target differ from its mount point.
	const guestPath = path.posix.normalize(input).replace(/\/+$/, "") || "/";
	if (CRITICAL_GUEST_PATHS.some((critical) => containsGuestPath(guestPath, critical))) {
		throw new Error(`${context} target shadows a critical guest system location: ${input}`);
	}
	if (guestPathsOverlap(guestPath, OVERLAY_LOWER_ROOT) || guestPathsOverlap(guestPath, OVERLAY_STATE_ROOT)) {
		throw new Error(`${context} target overlaps Ironbox's internal guest storage: ${input}`);
	}
	if (guestPathsOverlap(guestPath, GUEST_WORKSPACE)) {
		throw new Error(`${context} target conflicts with ${GUEST_WORKSPACE}: ${input}`);
	}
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
