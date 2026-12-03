// Verify the built export and Pi's real manifest-based extension discovery without starting a VM.
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import gondolinExtension, * as entry from "../dist/index.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const toolNames = ["bash", "edit", "find", "grep", "ls", "read", "write"];
const eventNames = ["before_agent_start", "session_shutdown", "session_start", "user_bash"];

test("the built ESM export registers the tools, command, and lifecycle hooks", () => {
	// The factory tests build the extension over fakes with is exported beside the default that binds production.
	assert.equal(typeof entry.createExtension, "function");
	const tools = [];
	const commands = [];
	const events = [];
	gondolinExtension({
		registerTool: (tool) => tools.push(tool.name),
		registerCommand: (name) => commands.push(name),
		on: (name) => events.push(name),
	});
	assert.deepEqual(tools.sort(), toolNames);
	assert.deepEqual(commands, ["gondolin"]);
	assert.deepEqual(events.sort(), eventNames);
});

test("Pi discovers and loads the source manifest and the compiled entry", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-ironbox-package-"));
	try {
		const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
		assert.equal(manifest.name, "@thecookiezen/pi-ironbox");
		assert.equal(manifest.license, "MIT");
		assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
		assert.equal(manifest.dependencies["@earendil-works/pi-coding-agent"], undefined);
		assert.equal(manifest.peerDependencies["@earendil-works/pi-coding-agent"], "*");
		await access(path.join(packageRoot, manifest.main));
		await access(path.join(packageRoot, manifest.types));
		for (const entry of [packageRoot, path.join(packageRoot, manifest.main)]) {
			const loaded = await discoverAndLoadExtensions([entry], root, path.join(root, "agent"));
			assert.deepEqual(loaded.errors, []);
			assert.equal(loaded.extensions.length, 1);
			const extension = loaded.extensions[0];
			assert.deepEqual([...extension.tools.keys()].sort(), toolNames);
			assert.deepEqual([...extension.commands.keys()], ["gondolin"]);
			assert.deepEqual([...extension.handlers.keys()].sort(), eventNames);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
