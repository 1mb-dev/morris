// Finds the installed playbook, points morris's own Pi folder at it, and proves that Pi
// loads it inside the box: the skills, the command files they name, and the push gate.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, realPath, trackedFiles } from "./box.js";
import { runBoxed } from "./check.js";
import { EXTENSION } from "./setup.js";

const PROBE = fileURLToPath(new URL("playbook-probe.js", import.meta.url));
const INSTALL = "git clone https://github.com/vnykmshr/playbook ~/playbook && ~/playbook/scripts/install.sh --target agents";
const MARK = /^Playbook command file: (\/.+\.md)$/m;

export function findPlaybook(skillsDir = join(homedir(), ".agents/skills")) {
	const names = existsSync(skillsDir) ? readdirSync(skillsDir) : [];
	const skills = [];
	const commands = [];
	for (const name of names) {
		const file = join(skillsDir, name, "SKILL.md");
		const command = existsSync(file) && readFileSync(file, "utf8").match(MARK)?.[1];
		if (!command) continue;
		skills.push(realPath(file));
		commands.push(command);
	}
	if (skills.length === 0) throw new Error(`the playbook is not installed. Install it: ${INSTALL} (with a clone you have, run only its scripts/install.sh --target agents)`);
	const gone = commands.filter((command) => !existsSync(command));
	if (gone.length) throw new Error(`the playbook's commands point at files that are gone (${gone.length}), such as ${gone[0]}. Run scripts/install.sh --target agents in your playbook clone, or get a new one: ${INSTALL}`);

	const root = git(dirname(commands[0]), "rev-parse", "--show-toplevel");
	if (!root) throw new Error(`the playbook command file ${commands[0]} is not in a git clone that git can read, and morris needs one: ${INSTALL}`);
	const gate = join(root, "hooks/pi-gate.js");
	const files = trackedFiles(root);
	for (const file of [gate, join(root, "hooks/external-action-gate.sh")]) {
		if (!files.includes(file)) throw new Error(`the playbook at ${root} has no ${file.slice(root.length + 1)}: update it to v2.40.0 or later`);
	}
	const trusted = [...new Set([root, realPath(skillsDir), ...skills.map(dirname)])];
	return { root, gate, skills, commands, trusted, readFiles: [...skills, ...files] };
}

// Returns the list of problems; empty means the playbook is in place.
export async function checkPlaybook(box, playbook) {
	const plan = { piRoot: box.pi.root, cwd: box.state.tmp, agentDir: box.state.agent, commands: playbook.commands, gate: playbook.gate, extension: EXTENSION };
	const found = await runBoxed(box, PROBE, plan, { cwd: box.state.tmp, edit: (text) => `${text}(deny network*)` });
	const problems = found.errors.map((error) => `playbook: ${error}`);
	problems.push(...found.extra.map((path) => `playbook: unexpected extension ${path}`));
	if (found.skills !== playbook.skills.length) problems.push(`playbook: Pi loaded ${found.skills} of ${playbook.skills.length} skills`);
	if (found.unreadable.length) problems.push(`playbook: ${found.unreadable.length} command files cannot be read in the box, such as ${found.unreadable[0]}`);
	if (!found.extensionLoaded) problems.push("check before done: not loaded");
	if (!found.gateLoaded) problems.push("push gate: not loaded");
	else if (!found.pushBlocked) problems.push("push gate: let a git push through unasked");
	else if (!found.statusAllowed) problems.push("push gate: stops harmless commands");
	return problems;
}
