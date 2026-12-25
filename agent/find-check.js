import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// `chosen` is the owner's morris.check, from .git/config: the box keeps the agent out of that file.
// `text` is what the command runs, where the agent can edit it.
export function findCheck(root, chosen) {
	if (chosen) return { command: chosen, text: chosen };
	if (existsSync(join(root, "package.json"))) {
		try {
			const text = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts?.test;
			if (text && !text.includes("no test specified")) return { command: "npm test", text };
		} catch {
			// A broken package.json has no check to offer; the agent may be halfway through writing it.
		}
	}
	if (existsSync(join(root, "Makefile"))) {
		const [text, target] = readFileSync(join(root, "Makefile"), "utf8").match(/^(check|test):.*(?:\n\t.*)*/m) ?? [];
		if (target) return { command: `make ${target}`, text };
	}
	return undefined;
}
