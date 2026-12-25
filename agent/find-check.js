import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

// Undefined if there is none. Throws for what is no plain file of the project's own: a pipe would
// never end, and the box cannot read what a link outside leads to.
function read(root, name) {
	const path = join(root, name);
	if (!existsSync(path)) return undefined;
	const file = realpathSync(path);
	if (!file.startsWith(realpathSync(root) + sep) || !statSync(file).isFile()) {
		throw new Error(`${path} is no plain file inside the project, so its check cannot be read. Put a plain file there, or name the check: git config morris.check '<command>'`);
	}
	return readFileSync(file, "utf8");
}

// `chosen` is the owner's morris.check, from .git/config: the box keeps the agent out of that file.
// `text` is what the command runs, where the agent can edit it.
export function findCheck(root, chosen) {
	if (chosen) return { command: chosen, text: chosen };
	const manifest = read(root, "package.json");
	try {
		const text = JSON.parse(manifest ?? "{}").scripts?.test;
		if (text && !text.includes("no test specified")) return { command: "npm test", text };
	} catch {
		// A broken package.json has no check to offer; the agent may be halfway through writing it.
	}
	const [text, target] = read(root, "Makefile")?.match(/^(check|test):.*(?:\n\t.*)*/m) ?? [];
	return target && { command: `make ${target}`, text };
}
