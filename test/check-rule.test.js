// When the project's check runs, across several prompts in one session.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { last, session, setup, skip } from "./helpers/session.js";

// Counts runs in a place git status does not look.
const count = (at) => `echo r >> '${join(at.project, ".git/objects/count")}'`;
const runs = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0);
const counted = (at) => runs(join(at.project, ".git/objects/count"));

test("an untrusted project comes with a warning off /trust", { skip }, async () => {
	const at = setup("untrusted", "true");
	mkdirSync(join(at.project, ".pi"));
	writeFileSync(join(at.project, ".pi/settings.json"), "{}");
	const run = await session(at, ["hi", "hi"], { prompts: ["a", "b"] });
	assert.equal(run.notes.filter((note) => note.includes("ignore Pi's advice to use /trust")).length, 1);
});

describe("the check before done", { concurrency: 3, skip }, () => {
	test("sees edits made from a subfolder", async () => {
		const at = setup("subfolder");
		at.git("config", "morris.check", count(at));
		mkdirSync(join(at.project, "pkg"));
		await session(at, [{ bash: "echo 1 > new.js" }, "done", { bash: "echo 22222 > new.js" }, "done"], { prompts: ["a", "b"], cwd: join(at.project, "pkg") });
		assert.equal(counted(at), 2);
	});

	test("finds the project's Makefile from a subfolder", async () => {
		const at = setup("makefile");
		writeFileSync(join(at.project, "Makefile"), "test:\n\ttrue\n");
		mkdirSync(join(at.project, "pkg"));
		const run = await session(at, ["hi"], { cwd: join(at.project, "pkg") });
		assert.doesNotMatch(run.errors, /no check found/);
	});

	test("sees edits before the first commit", async () => {
		const at = setup("unborn");
		at.git("update-ref", "-d", "HEAD");
		at.git("config", "morris.check", count(at));
		await session(at, [{ bash: "echo 1 > n.js; git add n.js; echo 2 >> n.js" }, "done", { bash: "echo 333 >> n.js" }, "done"], { prompts: ["a", "b"] });
		assert.equal(counted(at), 2);
	});

	test("outside git, runs only after a tool did", async () => {
		const at = setup("plain", undefined, { repo: false });
		const file = join(at.project, "count");
		writeFileSync(join(at.project, "Makefile"), `test:\n\techo r >> '${file}'\n`);
		await session(at, ["an answer", "another", { bash: "echo x > a" }, "done"], { prompts: ["q", "q", "change"] });
		assert.equal(runs(file), 1);
	});

	test("does not charge later questions for a failure already reported", async () => {
		const at = setup("reported");
		at.git("config", "morris.check", `${count(at)}; exit 1`);
		const run = await session(at, [{ bash: "echo 1 > n.js" }], { prompts: ["change", "what does it do?", "and why?"] });
		assert.equal(counted(at), 2);
		assert.equal(run.requests.length, 5);
		assert.equal(run.notes.filter((note) => note.startsWith("not done")).length, 1);
	});

	test("hands a failure back for a job that was queued during the check", async () => {
		const at = setup("queued", "sleep 1; exit 1");
		const replies = [{ bash: "echo 1 > a" }, "done", "tried once", { bash: "echo 2 > b" }, "done"];
		const run = await session(at, replies, { queued: { after: "tried once", message: "SECOND JOB" } });
		const asked = run.requests.findIndex((request) => /SECOND JOB/.test(last(request)));
		assert.ok(asked > 0, "the queued job ran");
		assert.ok(run.requests.slice(asked).some((request) => /so this is not done/.test(last(request))));
	});
});
