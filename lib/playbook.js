// Finds the installed playbook, points pitter's own Pi folder at it, and proves that Pi
// loads it inside the box: the skills, the command files they name, and the push gate.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { trackedFiles } from "./box.js";
import { runBoxed } from "./check.js";

const PROBE = fileURLToPath(new URL("playbook-probe.js", import.meta.url));
const INSTALL = "install it from a playbook clone: scripts/install.sh --target agents";
const MARK = /^Playbook command file: (\/.+\.md)$/m;

export function findPlaybook(skillsDir = join(homedir(), ".agents/skills")) {
	const names = existsSync(skillsDir) ? readdirSync(skillsDir) : [];
	const skills = [];
	const commands = [];
	for (const name of names) {
		const file = join(skillsDir, name, "SKILL.md");
		const command = existsSync(file) && readFileSync(file, "utf8").match(MARK)?.[1];
		if (!command) continue;
		skills.push(realpathSync.native(file));
		commands.push(command);
	}
	if (skills.length === 0) throw new Error(`no playbook skills in ${skillsDir}: ${INSTALL}`);
	const gone = commands.filter((command) => !existsSync(command));
	if (gone.length) throw new Error(`${gone.length} playbook skill(s) name a file that is gone, such as ${gone[0]}: ${INSTALL}`);

	const root = execFileSync("git", ["-C", join(commands[0], ".."), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	const gate = join(root, "hooks/pi-gate.js");
	const files = trackedFiles(root);
	for (const file of [gate, join(root, "hooks/external-action-gate.sh")]) {
		if (!files.includes(file)) throw new Error(`the playbook at ${root} has no ${file.slice(root.length + 1)}: update it to v2.40.0 or later`);
	}
	const trusted = [...new Set([root, realpathSync.native(skillsDir), ...skills.map(dirname)])];
	return { root, gate, skills, commands, trusted, readFiles: [...skills, ...files] };
}

// Built at every start from the owner's file, which the box cannot see. The rename replaces
// whatever sits at the target, so a planted link is never written through.
export function writeSettings(state, playbook) {
	const own = join(state.root, "settings.json");
	const settings = existsSync(own) ? JSON.parse(readFileSync(own, "utf8")) : {};
	Object.assign(settings, { skills: playbook.skills, extensions: [playbook.gate], defaultProjectTrust: "never" });
	const draft = join(state.canary, "settings.json");
	writeFileSync(draft, `${JSON.stringify(settings, null, 2)}\n`);
	renameSync(draft, join(state.agent, "settings.json"));
}

// Returns the list of problems; empty means the playbook is in place.
export async function checkPlaybook(box, playbook) {
	const plan = { piRoot: box.pi.root, cwd: box.state.tmp, agentDir: box.state.agent, commands: playbook.commands, gate: playbook.gate };
	const found = await runBoxed(box, PROBE, plan, { cwd: box.state.tmp, edit: (text) => `${text}(deny network*)` });
	const problems = found.errors.map((error) => `playbook: ${error}`);
	problems.push(...found.extra.map((path) => `playbook: unexpected extension ${path}`));
	if (found.skills !== playbook.skills.length) problems.push(`playbook: Pi loaded ${found.skills} of ${playbook.skills.length} skills`);
	if (found.unreadable.length) problems.push(`playbook: ${found.unreadable.length} command files cannot be read in the box, such as ${found.unreadable[0]}`);
	if (!found.gateLoaded) problems.push("push gate: not loaded");
	else if (!found.pushBlocked) problems.push("push gate: let a git push through unasked");
	else if (!found.statusAllowed) problems.push("push gate: stops harmless commands");
	return problems;
}
