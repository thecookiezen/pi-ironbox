/*
 * Route Pi's tools and shell commands through a Gondolin micro-VM.
 * The host working directory is writable at /workspace; additional mounts
 * from the global gondolin.json configuration are read-only, and overlays
 * expose host directories through writable views whose changes stay in the VM.
 * With keepVmAlive set, Pi processes in the same directory share one VM.
 *
 * This file is the Pi wiring: Pi's tools over the files of the Session's Guest, the /gondolin command, and the
 * lifecycle events. The Guest's lifecycle is session.ts; its files are guest.ts; its image is provisioning.ts,
 * whose outcome /gondolin only reports; which process boots the VM and which joins it is peers.ts.
 */

import path from "node:path";
import { connectToSession, findSession, type VM, type VMOptions } from "@earendil-works/gondolin";
import type { ExtensionCommandContext, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	formatSize,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_FIND_LIMIT } from "./guest.ts";
import { processVmFactory } from "./kept.ts";
import { GUEST_WORKSPACE, loadGondolinMounts, type OverlayPlan } from "./mounts.ts";
import { type AcquireVm, createPeers, vmRegistryDirectory } from "./peers.ts";
import {
	buildLogPath,
	gondolinSelectImage,
	type ImageOutcome,
	type ImageSelection,
	imageCacheDirectory,
	readBuildLog,
	type SelectImage,
} from "./provisioning.ts";
import { createSession, NothingToRebuildError, type SessionReport } from "./session.ts";

/** One line per overlay for /gondolin: the target, its host sources, and what becomes of writes. */
function describeOverlay(overlay: OverlayPlan, keptAlive: boolean): string {
	const sources = overlay.lowerLayers.map((layer) => layer.hostPath).join(", ");
	const lifetime = keptAlive
		? "discarded when the VM closes, which /reload does not close"
		: "discarded on shutdown or /reload";
	return `Overlay ${overlay.name}: ${overlay.guestPath} ← read-only host ${sources}; writes are guest-only and ${lifetime}`;
}

/** The line /gondolin shows about other Pi processes using this VM, none unless `keepVmAlive` asks for it. */
function describeKeptVm(keptAlive: boolean): string[] {
	return keptAlive
		? ["Kept VM: other Pi processes in this directory join it instead of booting one (keepVmAlive)"]
		: [];
}

function describeImage(image: ImageSelection, outcome: ImageOutcome | undefined): string {
	if (image.source === "default") return "Image: Gondolin's default image (no image or provision configured)";
	if (image.source === "image") return `Image: ${image.image} (configured image)`;
	// /gondolin boots first, so a prepared image shown here was booted and confirmed; anything else is not shown.
	if (outcome?.status !== "ready") return "Image: not prepared; see /gondolin image logs";
	const { imagePath, status, packages, builtAt, logPath } = outcome.image;
	const use =
		status === "reused" ? `reused from cache, built ${builtAt}` : `${status} this session for [${packages.join(", ")}]`;
	return `Image: ${imagePath} (${use}; log: ${logPath})`;
}

const IMAGE_COMMANDS = ["image rebuild", "image logs"];

/**
 * The Session's report, forwarded to the UI of the most recent context. Pi hands `ui` over only with an
 * event, command, or tool context, never to the factory, so the report is bound late and silent until then.
 */
function createReporter(): { bind(ui: ExtensionContext["ui"] | undefined): void; report: SessionReport } {
	let ui: ExtensionContext["ui"] | undefined;
	return {
		bind: (next) => {
			ui = next;
		},
		report: {
			status: (text, tone) => ui?.setStatus("gondolin", text === undefined ? undefined : ui.theme.fg(tone, text)),
			notify: (text, level) => ui?.notify(text, level),
		},
	};
}

export type ExtensionDependencies = {
	/**
	 * Boots a VM. One function per Pi process, shared by every runtime of it: a runtime finds the VM its
	 * predecessor kept for it through this factory.
	 */
	createVm: (options: VMOptions) => Promise<VM>;
	selectImage: SelectImage;
	/** Boots a VM or joins the one another Pi process keeps, as `keepVmAlive` asks; see peers.ts. */
	acquireVm?: AcquireVm;
};

function productionDependencies(): ExtensionDependencies {
	return {
		// Created once per process, so that a replaced runtime shares it with the runtime it replaces.
		createVm: processVmFactory(),
		selectImage: gondolinSelectImage,
		acquireVm: createPeers({ registryDir: vmRegistryDirectory(), gondolin: { findSession, connectToSession } }).acquire,
	};
}

export function createExtension(deps: ExtensionDependencies): ExtensionFactory {
	const { createVm, selectImage, acquireVm } = deps;
	return (pi) => {
		const localCwd = process.cwd();
		const localRead = createReadTool(localCwd);
		const localWrite = createWriteTool(localCwd);
		const localEdit = createEditTool(localCwd);
		const localBash = createBashTool(localCwd);
		const localGrep = createGrepTool(localCwd);
		const localFind = createFindTool(localCwd);
		const localLs = createLsTool(localCwd);

		const configPath = path.join(getAgentDir(), "gondolin.json");
		const { bind: bindUi, report } = createReporter();
		const session = createSession({
			createVm,
			selectImage,
			acquireVm,
			loadPlan: () => loadGondolinMounts(localCwd, configPath),
			report,
			workspacePath: localCwd,
		});

		async function rebuildImage(ctx: ExtensionCommandContext): Promise<void> {
			try {
				// The agent's tools would fail on a Guest that is closed underneath them, so it goes idle first.
				await session.rebuild(() => ctx.waitForIdle());
			} catch (error) {
				if (error instanceof NothingToRebuildError) {
					ctx.ui.notify(`Nothing to rebuild: ${configPath} does not declare provision.packages.`, "warning");
					return;
				}
				throw error;
			}
			const { image, imageOutcome } = session.snapshot();
			const imagePath = imageOutcome?.status === "ready" ? imageOutcome.image.imagePath : undefined;
			const packages = image.source === "provision" ? image.packages : [];
			ctx.ui.notify(`Gondolin image rebuilt for [${packages.join(", ")}]: ${imagePath}`, "info");
		}

		async function showBuildLog(ctx: ExtensionContext): Promise<void> {
			const { image, imageOutcome } = session.snapshot();
			if (image.source !== "provision" || !imageOutcome) {
				ctx.ui.notify(
					image.source === "provision"
						? `No build log: this session has not built the image. Logs of other sessions are in ${path.join(imageCacheDirectory(), "logs")}.`
						: `No build log: ${configPath} does not declare provision.packages.`,
					"warning",
				);
				return;
			}
			const logPath = buildLogPath(imageOutcome);
			const lines = await readBuildLog(imageOutcome);
			if (!lines) {
				ctx.ui.notify(`No build log at ${logPath}: it was deleted, or another machine built the image.`, "warning");
				return;
			}
			ctx.ui.notify([`Build log: ${logPath}`, ...lines].join("\n"), "info");
		}

		pi.on("session_start", async (_event, ctx) => {
			bindUi(ctx.ui);
			await session.guest();
		});

		pi.on("session_shutdown", async (event, ctx) => {
			bindUi(ctx.ui);
			// A runtime Pi replaces leaves its Guest's VM to its successor when the VM is kept alive.
			await session.shutdown(event?.reason);
		});

		pi.registerCommand("gondolin", {
			description:
				"Show Gondolin VM status; `/gondolin image rebuild` rebuilds the prepared image and `/gondolin image logs` shows its build log",
			handler: async (args, ctx) => {
				bindUi(ctx.ui);
				const subcommand = args.trim();
				// The image subcommands inspect and replace what a running VM boots from; they never start one.
				if (subcommand === "image rebuild") return rebuildImage(ctx);
				if (subcommand === "image logs") return showBuildLog(ctx);
				if (subcommand) {
					ctx.ui.notify(`Usage: /gondolin [${IMAGE_COMMANDS.join(" | ")}]`, "warning");
					return;
				}
				const running = await session.guest();
				const { image, imageOutcome } = session.snapshot();
				ctx.ui.notify(
					[
						`Gondolin VM: ${running.id}`,
						`Host workspace: ${localCwd}`,
						`Guest workspace: ${GUEST_WORKSPACE} (read-write)`,
						`Configuration: ${configPath}`,
						`Root disk: ${running.plan.rootfsSize} (temporary copy-on-write)`,
						describeImage(image, imageOutcome),
						`Temporary files: /tmp (disk-backed)`,
						...running.plan.readOnlyPaths.map((directory) => `Read-only mount: ${directory}`),
						...running.plan.overlays.map((overlay) => describeOverlay(overlay, running.plan.keepVmAlive)),
						...(running.plan.overlays.length
							? ["Overlay sources are readable by the agent; read-only prevents host changes, not disclosure"]
							: []),
						...describeKeptVm(running.plan.keepVmAlive),
						`Shell: ${running.shell}`,
					].join("\n"),
					"info",
				);
			},
		});

		pi.registerTool({
			...localRead,
			async execute(id, params, signal, onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return createReadTool(GUEST_WORKSPACE, { operations: files.read }).execute(id, params, signal, onUpdate);
			},
		});

		pi.registerTool({
			...localWrite,
			async execute(id, params, signal, onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return createWriteTool(GUEST_WORKSPACE, { operations: files.write }).execute(id, params, signal, onUpdate);
			},
		});

		pi.registerTool({
			...localEdit,
			async execute(id, params, signal, onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return createEditTool(GUEST_WORKSPACE, { operations: files.edit }).execute(id, params, signal, onUpdate);
			},
		});

		pi.registerTool({
			...localBash,
			async execute(id, params, signal, onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { bash } = await session.guest();
				return createBashTool(GUEST_WORKSPACE, { operations: bash }).execute(id, params, signal, onUpdate);
			},
		});

		pi.registerTool({
			...localLs,
			async execute(id, params, signal, onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return createLsTool(GUEST_WORKSPACE, { operations: files.ls }).execute(id, params, signal, onUpdate);
			},
		});

		pi.registerTool({
			...localFind,
			description: `Search the Gondolin VM for files by glob pattern. Returns absolute guest paths that can be passed directly to read. Searches /workspace by default; specify path to search an additional mount. Skips .git and node_modules. Output is truncated to ${DEFAULT_FIND_LIMIT} results or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first).`,
			async execute(_id, params, signal, _onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return files.find(params, signal);
			},
		});

		pi.registerTool({
			...localGrep,
			async execute(_id, params, signal, _onUpdate, ctx) {
				bindUi(ctx?.ui);
				const { files } = await session.guest();
				return files.grep(params, signal);
			},
		});

		pi.on("user_bash", async (_event, ctx) => {
			bindUi(ctx?.ui);
			return { operations: (await session.guest()).bash };
		});

		pi.on("before_agent_start", async (event, ctx) => {
			bindUi(ctx?.ui);
			const { readOnlyPaths, overlays } = (await session.guest()).plan;
			const localLine = `Current working directory: ${localCwd}`;
			const guestLine = `Current working directory: ${GUEST_WORKSPACE} (Gondolin VM; host workspace mounted from ${localCwd})`;
			const systemPrompt = event.systemPrompt.includes(localLine)
				? event.systemPrompt.replace(localLine, guestLine)
				: `${event.systemPrompt}\n\n${guestLine}`;
			const mountsPrompt = readOnlyPaths.length
				? `\n\nAdditional host directories mounted read-only in the Gondolin VM (same absolute paths; use absolute paths in tools and shell commands). Paths on these mounts stay read-only even if they contain the project; use /workspace paths or relative paths to modify the project:\n${readOnlyPaths.map((directory) => `- ${directory}`).join("\n")}`
				: "";
			const overlaysPrompt = overlays.length
				? `\n\nOverlay mounts in the Gondolin VM expose read-only host directories as writable merged views (use absolute paths in tools and shell commands). New files, modifications, deletions, and renames there affect only the temporary guest layer and are discarded when the VM stops; host files are never changed:\n${overlays
						.map(
							(overlay) => `- ${overlay.guestPath} ← ${overlay.lowerLayers.map((layer) => layer.hostPath).join(", ")}`,
						)
						.join("\n")}`
				: "";
			return { systemPrompt: systemPrompt + mountsPrompt + overlaysPrompt };
		});
	};
}

export default createExtension(productionDependencies());
