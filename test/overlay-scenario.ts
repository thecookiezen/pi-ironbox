// The shell scenario shared by the suites that exercise a real merged view, whether mounted locally in a
// process that may mount filesystems or inside a real Gondolin VM.

import path from "node:path";

export type OverlayScenario = {
	/** Entries of the merged target after the scenario, sorted. */
	entries: string[];
	/** Content of a file created through the overlay. */
	newText: string[];
	/** Content of a copied-up and appended lower file under its new name. */
	readme: string[];
	/** Whether the private sibling of the lower layer is reachable. */
	settings: string[];
};

/**
 * Copies a lower file up, deletes and renames lower entries, then prints each observation between
 * `---` markers: the listing, a new file, the modified file, and the sibling check.
 */
export function overlayScenarioCommand(target: string): string {
	return [
		`printf 'appended\n' >> ${target}/README.md`,
		`rm ${target}/org/example/lib.jar`,
		`mv ${target}/README.md ${target}/README-moved.md`,
		`ls -A ${target} && echo ---`,
		`cat ${target}/NEW.txt && echo ---`,
		`cat ${target}/README-moved.md && echo ---`,
		`test -e ${path.posix.dirname(target)}/settings.xml && echo exposed || echo hidden`,
	].join(" && ");
}

/** Parses the scenario output; directory order is filesystem-specific, so the listing is sorted. */
export function parseOverlayScenario(output: string): OverlayScenario {
	const [entries, newText, readme, settings] = output.split("---\n").map((part) => part.trim().split("\n"));
	return { entries: entries.sort(), newText, readme, settings };
}

/** What the scenario prints when the shell observes the same merged view as the file tools. */
export const expectedOverlayScenario: OverlayScenario = {
	entries: ["NEW.txt", "README-moved.md", "org"],
	newText: ["guest-only"],
	readme: ["lower layer", "appended"],
	settings: ["hidden"],
};
