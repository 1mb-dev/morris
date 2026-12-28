import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { findPi, findProject, stateDirs } from "../lib/box.js";
import { checkPlaybook, findPlaybook } from "../lib/playbook.js";
import { writeSetup } from "../lib/setup.js";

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
	writeSetup(at.state, playbook);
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
	assert.throws(() => findPlaybook(join(root, "nowhere")), /run only its scripts\/install\.sh --target agents\)$/);
	const moved = setup("moved");
	rmSync(join(moved.repo, "commands/core/pb-two.md"));
	assert.throws(() => findPlaybook(moved.skills), /point at files that are gone \(1\), such as .*pb-two\.md\./);
	const unpacked = setup("unpacked");
	renameSync(join(unpacked.repo, ".git"), join(unpacked.repo, "not-git"));
	assert.throws(() => findPlaybook(unpacked.skills), /^Error: the playbook command file .* is not in a git clone .*install\.sh --target agents$/);
	const old = setup("old");
	rmSync(join(old.repo, "hooks/pi-gate.js"));
	assert.throws(() => findPlaybook(old.skills), /update it to v2\.40\.0/);
});

test("a failed test says that the agent does not start", () => {
	const at = setup("told", ALLOW);
	const home = join(root, "told");
	mkdirSync(join(home, ".agents"));
	symlinkSync(at.skills, join(home, ".agents/skills"));
	const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/morris.js"), "check"], { cwd: at.project, encoding: "utf8", env: { ...process.env, HOME: home, MORRIS_DIR: join(home, "state") } });
	assert.equal(status, 1);
	assert.equal(stderr, "FAIL push gate: let a git push through unasked\nmorris: the box or the playbook failed its test, so the agent does not start\n");
});

test("neither the playbook nor its installed skills can be opened as the project", () => {
	const at = setup("overlap");
	const { trusted } = findPlaybook(at.skills);
	for (const dir of [at.repo, at.skills, join(at.skills, "pb-one"), join(root, "overlap")]) {
		assert.throws(() => findProject(dir, stateDirs(join(root, "overlap-state")), trusted), /morris relies on/, dir);
	}
});
