// Load the global Gondolin configuration and build writable and read-only host mounts.

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ReadonlyProvider, RealFSProvider, type VirtualProvider } from "@earendil-works/gondolin";

export const GUEST_WORKSPACE = "/workspace";

export type GondolinMounts = {
	mounts: Record<string, VirtualProvider>;
	readOnlyPaths: string[];
	rootfsSize: string;
};

/** Load extra read-only directories; a missing configuration keeps the workspace-only default. */
export async function loadGondolinMounts(localCwd: string, configPath: string): Promise<GondolinMounts> {
	const mounts: Record<string, VirtualProvider> = {
		[GUEST_WORKSPACE]: new RealFSProvider(localCwd),
	};
	let content: string;
	try {
		content = await readFile(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mounts, readOnlyPaths: [], rootfsSize: "8G" };
		throw new Error(`Could not read Gondolin configuration ${configPath}`, { cause: error });
	}

	try {
		// Trust boundary: this JSON is user-authored configuration.
		const config: unknown = JSON.parse(content);
		if (typeof config !== "object" || config === null || Array.isArray(config)) {
			throw new Error("Expected an object with a readOnlyPaths array");
		}
		if (Object.keys(config).some((key) => key !== "readOnlyPaths" && key !== "rootfsSize")) {
			throw new Error("Only readOnlyPaths and rootfsSize are supported");
		}
		const rootfsSize: unknown = "rootfsSize" in config ? config.rootfsSize : "8G";
		if (typeof rootfsSize !== "string" || !/^[1-9]\d*[KMGT]?$/i.test(rootfsSize)) {
			throw new Error('rootfsSize must be a positive integer byte count or a size with K/M/G/T suffix, such as "8G"');
		}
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
		return { mounts, readOnlyPaths, rootfsSize };
	} catch (error) {
		throw new Error(`Invalid Gondolin configuration ${configPath}: ${String(error)}`, { cause: error });
	}
}

function pathsOverlap(left: string, right: string): boolean {
	return isInsidePath(left, right) || isInsidePath(right, left);
}

function isInsidePath(root: string, value: string): boolean {
	const relative = path.relative(root, value);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
