import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { findPi, stateDirs } from "../lib/box.js";
import { checkPlaybook, findPlaybook, writeSettings } from "../lib/playbook.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));
const pi = findPi();

const BLOCK = 'export default (pi) => pi.on("tool_call", (e) => e.input.command.includes("push") ? { block: true } : undefined);';
const ALLOW = 'export default (pi) => pi.on("tool_call", () => undefined);';

// A small stand-in playbook, so the tests need no clone and can break it freely.
function setup(name, gate = BLOCK) {
	const base = join(root, name);
	const repo = join(base, "playbook");
	const skills = join(base, "skills");
	const project = join(base, "project");
	for (const dir of ["commands/core", "hooks", "todos"]) mkdirSync(join(repo, dir), { recursive: true });
	mkdirSync(project);
	writeFileSync(join(repo, "hooks/pi-gate.js"), gate);
	writeFileSync(join(repo, "hooks/external-action-gate.sh"), "exit 0\n");
	writeFileSync(join(repo, "todos/note.md"), "private");
	for (const skill of ["pb-one", "pb-two"]) {
		const command = join(repo, `commands/core/${skill}.md`);
		writeFileSync(command, "do it");
		mkdirSync(join(skills, skill), { recursive: true });
		writeFileSync(join(skills, skill, "SKILL.md"), `---\nname: ${skill}\ndescription: "x"\n---\n\nPlaybook command file: ${command}\n`);
	}
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "add", "commands", "hooks"]);
	return { repo, skills, project, state: stateDirs(join(base, "state")) };
}

function check(at, playbook) {
	writeSettings(at.state, playbook);
	return checkPlaybook({ state: at.state, project: at.project, pi, readFiles: playbook.readFiles }, playbook);
}

describe("the playbook in the box", { concurrency: 3 }, () => {
	test("loads, and its private notes are not opened", async () => {
		const at = setup("whole");
		const playbook = findPlaybook(at.skills);
		assert.ok(!playbook.readFiles.some((file) => file.includes("todos")));
		assert.deepEqual(await check(at, playbook), []);
	});

	test("goes red when the gate lets a push through", async () => {
		const at = setup("open-gate", ALLOW);
		assert.deepEqual(await check(at, findPlaybook(at.skills)), ["push gate: let a git push through unasked"]);
	});

	test("goes red when the gate does not load", async () => {
		const at = setup("broken-gate", "export default 1;");
		const problems = await check(at, findPlaybook(at.skills));
		assert.ok(problems.includes("push gate: not loaded"), problems.join("\n"));
	});

	test("goes red when the box hides the command files", async () => {
		const at = setup("hidden");
		const playbook = findPlaybook(at.skills);
		playbook.readFiles = playbook.readFiles.filter((file) => !file.includes("/commands/"));
		assert.match((await check(at, playbook)).join("\n"), /2 command files cannot be read/);
	});
});

test("a missing, moved or old playbook is refused with the way to fix it", () => {
	assert.throws(() => findPlaybook(join(root, "nowhere")), /install\.sh --target agents/);
	const moved = setup("moved");
	rmSync(join(moved.repo, "commands/core/pb-two.md"));
	assert.throws(() => findPlaybook(moved.skills), /name a file that is gone/);
	const old = setup("old");
	rmSync(join(old.repo, "hooks/pi-gate.js"));
	assert.throws(() => findPlaybook(old.skills), /update it to v2\.40\.0/);
});

test("settings point at the playbook and keep the owner's other keys", () => {
	const at = setup("settings");
	const file = join(at.state.agent, "settings.json");
	writeFileSync(file, JSON.stringify({ defaultModel: "some-model", extensions: [] }));
	const playbook = findPlaybook(at.skills);
	writeSettings(at.state, playbook);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { defaultModel: "some-model", extensions: [playbook.gate], skills: playbook.skills });
});
