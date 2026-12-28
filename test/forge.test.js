// The forge arc's own record, and the line about finders that were never opened.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { FINDERS } from "../agent/forge.js";
import { findPlaybook } from "../lib/playbook.js";
import { last, session, setup, skip } from "./helpers/session.js";

const command = (name) => findPlaybook().commands.find((file) => basename(file) === `${name}.md`);
const open = (...names) => ({ bash: `cat ${names.map((name) => `'${command(name)}'`).join(" ")} > /dev/null` });
const ONLY_PASSED = /^morris: checked: `true` passed \(.* s\)\n$/;
const WORK = { bash: "echo x > a.txt" };
const RECORD = { bash: "mkdir -p todos/forge; echo todos/ > .gitignore; echo stage > todos/forge/x.md" };

describe("a forge arc", { concurrency: 3, skip }, () => {
	test("without its record is handed back once, and keeps its question", async () => {
		const at = setup("no-record", "true");
		const run = await session(at, [open("pb-forge"), WORK, "May I commit?", "May I commit?", "answer"], { prompts: ["go", "and?"] });
		const asked = run.requests.filter((request) => /todos\/forge/.test(last(request)));
		assert.equal(asked.length, 1);
		assert.match(last(asked[0]), /Do nothing else.*questions/);
		assert.equal(run.requests.length, 5);
	});

	test("with its record is left alone", async () => {
		const run = await session(setup("record", "true"), [open("pb-forge", "pb-review", "pb-preflight"), RECORD, "done"]);
		assert.equal(run.requests.length, 3);
		assert.match(run.errors, ONLY_PASSED);
	});

	test("names the finders that were not opened, to the owner only, after work was done", async () => {
		const at = setup("finders", "true");
		const run = await session(at, [open("pb-forge", "pb-review"), RECORD, { bash: "echo x > a.js" }, "done", "just talk"], { prompts: ["go", "why?"] });
		const lines = run.notes.filter((note) => note.startsWith("forge:"));
		assert.equal(lines.length, 1, JSON.stringify(run.notes));
		assert.match(lines[0], /pb-preflight was never opened in this session, and pb-forge asks for it every time\. To open it: \/skill:pb-preflight$/);
		assert.doesNotMatch(lines[0], /pb-review/);
		assert.ok(run.requests.every((request) => !/never opened/.test(JSON.stringify(request.messages))));
	});

	test("still names them when the record had to be asked for, and once only", async () => {
		const at = setup("late-record", "true");
		writeFileSync(join(at.project, ".gitignore"), "todos/\n");
		at.git("add", ".gitignore");
		at.git("commit", "-qm", "ignore");
		const late = { bash: "mkdir -p todos/forge; echo stage > todos/forge/x.md" };
		const run = await session(at, [open("pb-forge"), WORK, "done", late, "done", { bash: "echo y > b.txt" }, "done"], { prompts: ["go", "more"] });
		assert.equal(run.notes.filter((note) => /^forge: pb-review and pb-preflight/.test(note)).length, 1, JSON.stringify(run.notes));
	});

	test("asks for nothing when forge was only read, and does not ask again after a resume", async () => {
		const read = await session(setup("only-read", "true"), [open("pb-forge"), "It is a step runner."]);
		assert.equal(read.requests.length, 2);
		const before = await session(setup("read-later", "true"), [WORK, "done", open("pb-forge"), "It is a step runner."], { prompts: ["work", "what is forge?"] });
		assert.equal(before.requests.length, 4);
		const at = setup("ask-once", "true");
		await session(at, [open("pb-forge"), WORK, "done", "no"], { id: "s2" });
		const again = await session(at, [{ bash: "echo z > c.txt" }, "done"], { id: "s2" });
		assert.equal(again.requests.length, 2);
	});

	test("is not satisfied by an archived record, or by a file where the folder should be", async () => {
		const at = setup("archived", "true");
		mkdirSync(join(at.project, "todos/done"), { recursive: true });
		writeFileSync(join(at.project, "todos/done/forge-old.md"), "SHIPPED");
		writeFileSync(join(at.project, "todos/forge"), "not a folder");
		const run = await session(at, [open("pb-forge"), WORK, "done", "done"]);
		assert.match(last(run.requests[3]), /it has no record/);
	});

	test("closed before a resume is not asked for its record", async () => {
		const at = setup("closed", "true");
		const close = { bash: "mkdir -p todos/done; mv todos/forge/x.md todos/done/forge-x.md" };
		await session(at, [open("pb-forge"), RECORD, close, "done"], { id: "s3" });
		const again = await session(at, [WORK, "done"], { id: "s3" });
		assert.equal(again.requests.length, 2);
	});

	test("is not looked for when forge was never opened", async () => {
		const run = await session(setup("no-forge", "true"), [open("pb-start"), { bash: "echo x > a" }, "done"]);
		assert.equal(run.requests.length, 3);
		assert.match(run.errors, ONLY_PASSED);
	});

	test("is described by the playbook the way morris expects", () => {
		const text = readFileSync(command("pb-forge"), "utf8");
		assert.match(text, /one file per deliverable at `todos\/forge\/\{slug\}\.md`/);
		assert.match(text, /`todos\/done\/forge-<slug>\.md`/);
		for (const name of FINDERS) assert.match(text, new RegExp(`^\\| [^|]*\\(\`/${name}\\b[^|]*\\|[^|]*\\| Always`, "m"));
	});
});

describe("a resumed session", { skip }, () => {
	test("is warned about changes made since, not about the agent's own", async () => {
		const at = setup("resumed", "true");
		await session(at, [{ bash: "echo x > a.txt" }, "done"], { id: "s1" });
		const own = await session(at, ["hello"], { id: "s1" });
		assert.equal(own.errors, "morris: not checked: git sees no new change\n");
		writeFileSync(join(at.project, "mine.txt"), "x");
		const mixed = await session(at, ["hello"], { id: "s1" });
		assert.match(mixed.errors, /2 uncommitted changes here already\. Commit or stash them first/);
	});

	test("says nothing of the finders while only the plan is written, and does once something is built", async () => {
		const named = (run) => run.notes.filter((note) => note.startsWith("forge:"));
		const save = { bash: "git add .gitignore && git commit -qm ignore" };
		const run = await session(setup("planning", "true"), [open("pb-forge"), RECORD, "your call?", save, "ok"], { prompts: ["plan", "save it"] });
		assert.deepEqual(named(run), []);
		const built = await session(setup("built", "true"), [open("pb-forge"), RECORD, "your call?", { bash: "echo x > a.js" }, "done"], { prompts: ["plan", "build"] });
		assert.equal(named(built).length, 1, JSON.stringify(built.notes));
		const early = await session(setup("before-forge", "true"), [{ bash: "echo x > a.js" }, "done", open("pb-forge"), RECORD, "your call?"], { prompts: ["fix", "plan"] });
		assert.deepEqual(named(early), []);
	});

	test("counts every kind of edit as building, and nothing under todos", async () => {
		const named = (run) => run.notes.filter((note) => note.startsWith("forge:")).length;
		const play = async (name, build, { ignore = true, record = true } = {}) => {
			const at = setup(name, "true");
			writeFileSync(join(at.project, "kept.js"), "one\n");
			writeFileSync(join(at.project, "é.js"), "one\n");
			at.git("add", "kept.js");
			at.git("commit", "-qm", "kept");
			const plan = ignore ? RECORD : { bash: "mkdir -p todos/forge; echo stage > todos/forge/x.md" };
			const replies = record ? [open("pb-forge"), plan, "your call?", build, "done"] : [open("pb-forge"), build, "done", RECORD, "done"];
			return named(await session(at, replies, { prompts: record ? ["plan", "build"] : ["go", "why?"] }));
		};
		const runs = await Promise.all([
			play("edit-tracked", { bash: "echo two > kept.js" }),
			play("edit-and-commit", { bash: "echo two > kept.js && git add kept.js && git commit -qm two" }),
			play("edit-untracked", { bash: "echo three >> é.js" }),
			play("asked-for-record", { bash: "echo two > kept.js" }, { record: false }),
			play("only-todos", { bash: "echo more >> todos/forge/x.md" }, { ignore: false }),
		]);
		assert.deepEqual(runs, [1, 1, 1, 1, 0]);
	});
});
