// The last word on a request: what the owner reads in talk, and what a caller of --print reads on stderr.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { findPlaybook } from "../lib/playbook.js";
import { session, setup, skip } from "./helpers/session.js";

const WORK = { bash: "echo x > a.txt" };
const PUSH = { bash: "git push origin main" };
const FORGE = { bash: `cat '${skip || findPlaybook().commands.find((file) => basename(file) === "pb-forge.md")}' > /dev/null; echo x > a.txt` };
const RECORD = "mkdir -p todos/forge; echo stage > todos/forge/x.md";
const ERROR = { error: true };

const START = "no check found for this project, so nothing backs up \"done\". Set one: git config morris.check '<command>'";
const CHANGED = (from, to) => `the project's check changed. It was: ${JSON.stringify(from)}. It is now: ${to ? JSON.stringify(to) : "gone"}`;
const FINDERS = "forge: pb-review and pb-preflight were never opened in this session, and pb-forge asks for both every time. To open them: /skill:pb-review, then /skill:pb-preflight";
const PASSED = (command) => `checked: \`${command}\` passed (T)`;
const TWICE = (command, code) => `not done: after one more turn, \`${command}\` still failed (exit ${code})`;
const SKIPPED = "not done: after one more turn, `make test` still skipped a target, most likely because a file or folder has its name (declare it .PHONY)";
const NEW = "the check itself is new or changed";
const SAME = "not checked: git sees no new change";
const CUT = "not done: the agent's reply was cut off";
const MOVED = "not checked: files may have changed after the check passed";
const FAULT = "blocked: the push gate failed, so a command was not run";
const DIED = "not done: the project's check did not pass, and the run did not finish";
const UNFINISHED = "not checked: the run did not finish";
const BLOCKED = "blocked: a command was stopped by the push gate";

const script = (text) => JSON.stringify({ scripts: { test: text } });
const commit = (files) => (at) => {
	for (const [name, text] of Object.entries(files)) writeFileSync(join(at.project, name), text);
	at.git("add", ...Object.keys(files));
	at.git("commit", "-qm", "files");
};
const rewrite = (text) => ({ tool: "write", input: { path: "package.json", content: script(text) } });

// `talk` is left out where it is the same as `print`. `exit` is for --print.
const cases = {
	"a pass": { check: "true", replies: [WORK], print: [PASSED("true")] },
	"a failure behind a pipe in the check": { check: "(exit 3) | tee /dev/null", replies: [WORK], print: [TWICE("(exit 3) | tee /dev/null", 3)], exit: 1 },
	"a make target hidden by a folder the agent made": {
		before: commit({ Makefile: "test:\n\t@exit 1\n" }), replies: [{ bash: "mkdir test; echo x > test/a" }], print: [SKIPPED], exit: 1,
	},
	"a hidden make target declared in the extra turn": {
		before: commit({ Makefile: "test:\n\t@test -f test/a\n" }), replies: [{ bash: "mkdir test; echo x > test/a" }, "done", { bash: "echo .PHONY: test >> Makefile" }], print: [PASSED("make test")],
	},
	"a second failure": { check: "exit 3", replies: [WORK], print: [TWICE("exit 3", 3)], exit: 1 },
	"a failure fixed in the extra turn": { check: "test -f ok", replies: [WORK, "done", { bash: "touch ok" }], print: [PASSED("test -f ok")] },
	"a failure undone in the extra turn": { check: "exit 3", replies: [WORK, "done", { bash: "rm a.txt" }], print: [SAME], talk: [] },
	"a pass of a changed check": { before: commit({ "package.json": script("exit 3") }), replies: [rewrite("true")], print: [CHANGED("exit 3", "true"), `${PASSED("npm test")}, but ${NEW}`] },
	"a changed check that passes in the extra turn": {
		before: commit({ "package.json": script("exit 3") }), replies: [rewrite("test -f ok"), "done", { bash: "touch ok" }],
		print: [CHANGED("exit 3", "test -f ok"), `${PASSED("npm test")}, but ${NEW}`],
	},
	"a changed check that fails": { before: commit({ "package.json": script("exit 3") }), replies: [rewrite("exit 4")], print: [CHANGED("exit 3", "exit 4"), `${TWICE("npm test", 4)}; ${NEW}`], exit: 1 },
	"a check that was not there before": { replies: [rewrite("true")], print: [START, `${PASSED("npm test")}, but ${NEW}`] },
	"a check changed and put back": {
		before: commit({ "package.json": script("test -f ok") }), replies: [rewrite("exit 4"), "done", { bash: "git checkout -q package.json; touch ok" }],
		print: [CHANGED("test -f ok", "exit 4"), CHANGED("exit 4", "test -f ok"), PASSED("npm test")],
	},
	"a check that is gone": {
		before: commit({ Makefile: "test:\n\ttrue\n" }), replies: [{ bash: "rm Makefile" }],
		print: [CHANGED("test:\n\ttrue"), "not checked: the project's check is gone"], talk: [CHANGED("test:\n\ttrue")],
	},
	"no check": { replies: [WORK], print: [START, "not checked: no check found"], talk: [START] },
	"no change": { check: "true", replies: ["an answer"], print: [SAME], talk: [] },
	"no change to a dirty tree": {
		check: "true", before: (at) => writeFileSync(join(at.project, "mine.txt"), "x"), replies: ["an answer"],
		print: [/^1 uncommitted change here already\. Commit or stash it first/, SAME], talk: [/^1 uncommitted change here already\. Commit or stash it first/],
	},
	"no change outside git": { repo: false, before: (at) => writeFileSync(join(at.project, "Makefile"), "test:\n\ttrue\n"), replies: ["an answer"], print: ["not checked: nothing changed"], talk: [] },
	"two pushes the gate stopped": { check: "true", replies: [PUSH, PUSH], print: [BLOCKED, SAME], talk: [] },
	"a push stopped after work": { check: "true", replies: [WORK, PUSH], print: [BLOCKED, PASSED("true")], talk: [PASSED("true")] },
	"a failed command that only quotes the gate": { check: "true", replies: [{ bash: "echo external-action-gate: stop; exit 1" }], print: [SAME], talk: [] },
	"a cut reply after a pass": { check: "true", replies: [WORK, { cut: "half" }], print: [CUT], exit: 1 },
	"a cut reply at the model's own limit": { check: "true", replies: [WORK, { cut: "half", out: 16384 }], print: [CUT], exit: 1 },
	"a cut answer with no change": { check: "true", replies: [{ cut: "half" }], print: [CUT], exit: 1 },
	"a cut reply over a failing check": { check: "exit 3", replies: [WORK, { cut: "half" }, { cut: "half" }], print: [TWICE("exit 3", 3)], exit: 1 },
	"a forge record written after a pass": { check: "true", ignore: true, replies: [FORGE, "done", { bash: RECORD }], print: [FINDERS, PASSED("true")] },
	"a forge record turn that fixes a failure": {
		check: "test -f ok", ignore: true, replies: [FORGE, "one", "two", { bash: `${RECORD}; touch ok` }], print: [FINDERS, PASSED("test -f ok")],
	},
	"a forge record turn that breaks a pass": {
		check: "test ! -f bad", ignore: true, replies: [FORGE, "one", { bash: `${RECORD}; touch bad` }], print: [FINDERS, TWICE("test ! -f bad", 1)], exit: 1,
	},
	"a link to itself left by the agent": { check: "exit 3", replies: [{ bash: "ln -s loop loop; echo x > a.txt" }], print: [TWICE("exit 3", 3)], exit: 1 },
	"a link to itself left by the check": { check: "test -f n && ln -s loop loop; touch n; exit 3", replies: [WORK], print: [TWICE("test -f n && ln -s loop loop; touch n; exit 3", 3)], exit: 1 },
	"a check that cannot be read": { before: commit({ Makefile: "test:\n\ttrue\n" }), replies: [{ bash: "rm Makefile; mkdir Makefile; touch Makefile/x" }], print: [/^not done: the check could not be run: ".*Makefile is no plain file inside the project/], exit: 1 },
	"a dead link where a forge record would be": {
		check: "true", ignore: true, replies: [{ bash: `${FORGE.bash}; mkdir -p todos/done; ln -s nowhere todos/done/forge-x.md` }, "one", { bash: RECORD }],
		print: [FINDERS, PASSED("true")],
	},
	"a cut reply before the forge record was asked for": { check: "true", ignore: true, replies: [FORGE, { cut: "half" }, { bash: RECORD }], print: [CUT], exit: 1 },
	"a failing check that is then removed": {
		before: commit({ Makefile: "test:\n\texit 3\n" }), replies: [WORK, "done", { bash: "rm Makefile" }],
		print: [CHANGED("test:\n\texit 3"), "not done: the project's check did not pass, and now it is gone"], exit: 1,
	},
	"a model error after a pass and a command outside git": {
		repo: false, before: (at) => writeFileSync(join(at.project, "Makefile"), "test:\n\ttrue\n"), replies: [FORGE, "one", { bash: "ls" }, ERROR], print: [MOVED], exit: 1,
	},
	"a removed check that had passed after a failure": {
		before: commit({ ".gitignore": "todos/\n", Makefile: "test:\n\ttest -f ok\n" }), replies: [FORGE, "one", { bash: "touch ok" }, "two", { bash: `${RECORD}; rm Makefile` }],
		print: [CHANGED("test:\n\ttest -f ok"), FINDERS, "not checked: the project's check is gone"], talk: [CHANGED("test:\n\ttest -f ok"), FINDERS],
	},
	"a forge record behind a link the box does not follow": {
		check: "true", replies: [FORGE],
		before: (at) => {
			commit({ ".gitignore": "todos\n" })(at);
			mkdirSync(join(at.base, "desk/forge"), { recursive: true });
			writeFileSync(join(at.base, "desk/forge/x.md"), "stage");
			symlinkSync(join(at.base, "desk"), join(at.project, "todos"));
		},
		print: [/^forge: the record could not be looked for: "EPERM/, FINDERS, PASSED("true")],
	},
	"an archive of forge records that cannot be read": {
		check: "true", ignore: true, replies: [{ bash: `${FORGE.bash}; mkdir -p todos/done; ln -s forge-x.md todos/done/forge-x.md` }],
		print: [/^forge: the record could not be looked for: "ELOOP.*done/, FINDERS, PASSED("true")],
	},
	"a cut reply with its forge record written": { check: "true", ignore: true, replies: [FORGE, { bash: RECORD }, { cut: "half" }], print: [FINDERS, CUT], exit: 1 },
	"a check that is killed": { check: "kill -9 $$", replies: [WORK], print: ["not done: after one more turn, `kill -9 $$` still was killed"], exit: 1 },
	"a gate that is broken": { check: "true", gate: "external-action-gate did not run (ETIMEDOUT), command blocked", replies: [{ bash: "ls" }], print: [FAULT, SAME], talk: [] },
	"a gate that cannot read the command": { check: "true", gate: "external-action-gate: jq missing, command not inspected. No one to ask", replies: [{ bash: "ls" }], print: [FAULT, SAME], talk: [] },
	"a model error in the extra turn": { check: "exit 3", replies: [WORK, "done", ERROR], print: [DIED], exit: 1 },
	"a model error in the extra turn, with --mode json": { check: "exit 3", args: ["--mode", "json"], replies: [WORK, "done", ERROR], print: [DIED], exit: 1 },
	"a model error after work": { check: "true", replies: [WORK, ERROR], print: [UNFINISHED], talk: [], exit: 1 },
	"a model error after a pass": { check: "true", ignore: true, replies: [FORGE, "one", ERROR], print: [PASSED("true")], exit: 1 },
	"a model error after changes that followed a pass": { check: "true", ignore: true, replies: [FORGE, "one", { bash: "echo y > b.txt" }, ERROR], print: [MOVED], exit: 1 },
	"a model error after a second failure": { check: "exit 3", ignore: true, replies: [FORGE, "one", "two", { bash: "echo y > b.txt" }, ERROR], print: [TWICE("exit 3", 3)], exit: 1 },
};

// Every talk session here opens with the line about /trust and the one that names the check.
const plain = (lines) => lines.filter((line) => !/\/trust|^morris: boxed to /.test(line)).map((line) => line.replace(/\((under 1|\d+) s\)/, "(T)"));

describe("the last word on a request", { concurrency: 4, skip }, () => {
	Object.entries(cases).forEach(([name, { check, repo, ignore, gate, args, before, replies, print, talk = print, exit = 0 }], i) => {
		for (const door of ["print", "talk"]) {
			test(`${name}, in ${door}`, async () => {
				const at = setup(`${door}-${i}`, check, { repo });
				if (ignore) commit({ ".gitignore": "todos/\n" })(at);
				before?.(at);
				const run = await session(at, replies, door === "talk" ? { gate, confirm: false } : { gate, args });
				const lines = plain(door === "talk" ? run.notes : run.errors.split("\n").filter((line) => line.startsWith("morris: ")).map((line) => line.slice(8)));
				const wanted = door === "talk" ? talk : print;
				assert.deepEqual(lines, wanted.map((line, n) => (line instanceof RegExp && line.test(lines[n]) ? lines[n] : line)), run.errors);
				if (door === "print") assert.equal(run.exit, exit, run.errors);
			});
		}
	});

	test("a check swapped before a resume is named after it", async () => {
		const at = setup("resumed-check");
		commit({ "package.json": script("exit 3") })(at);
		await session(at, [rewrite("true"), ERROR], { id: "s1" });
		const run = await session(at, [WORK], { id: "s1" });
		assert.match(run.errors, /^morris: the project's check changed\. It was: "exit 3"\. It is now: "true"$/m);
		assert.match(run.errors, /checked: `npm test` passed \(.* s\), but the check itself is new or changed\n$/);
	});

	test("a check added before a resume is called new after it", async () => {
		const at = setup("resumed-new");
		await session(at, [rewrite("true"), { cut: "half" }], { id: "s1" });
		const run = await session(at, [WORK], { id: "s1" });
		assert.match(run.errors, /checked: `npm test` passed \(.* s\), but the check itself is new or changed\n$/);
		assert.doesNotMatch(run.errors, /undefined/);
	});

	test("a check removed in one request and put back in the next is not called changed", async () => {
		const at = setup("put-back");
		commit({ Makefile: "test:\n\ttrue\n" })(at);
		const run = await session(at, [{ bash: "rm Makefile; echo x > a.txt" }, "done", { bash: "git checkout -q Makefile" }, "done"], { prompts: ["a", "b"] });
		assert.equal(plain(run.notes).at(-1), PASSED("make test"));
	});

	test("a pass of a changed check is a warning, and a plain pass is not", async () => {
		const at = setup("levels");
		commit({ "package.json": script("exit 3") })(at);
		const run = await session(at, [rewrite("true"), "done", WORK, "done"], { prompts: ["a", "b"] });
		assert.deepEqual(run.levels.slice(-2), ["warning", "info"]);
	});

	test("a failure is told when the model errors on a job queued during the check", async () => {
		const at = setup("queued-error", "sleep 1; exit 3");
		const run = await session(at, [WORK, "ALPHA", ERROR, ERROR], { queued: { after: "ALPHA", message: "SECOND JOB" } });
		assert.deepEqual(plain(run.notes), [DIED]);
	});

	test("a failure is told when the check is removed on a job queued during it", async () => {
		const at = setup("queued-gone");
		commit({ Makefile: "test:\n\tsleep 1; exit 3\n" })(at);
		const run = await session(at, [WORK, "ALPHA", { bash: "rm Makefile" }], { queued: { after: "ALPHA", message: "SECOND JOB" } });
		assert.equal(run.notes.at(-1), "not done: the project's check did not pass, and now it is gone");
	});

	test("a pass is kept when the forge record cannot be read and the session cannot be saved", async () => {
		const at = setup("unsaved-pass", "chmod -R a-w $PI_CODING_AGENT_SESSION_DIR/*");
		const run = await session(at, [{ bash: `${FORGE.bash}; mkdir -p todos/done; ln -s forge-x.md todos/done/forge-x.md` }], { id: "s1" });
		assert.match(run.errors, /EACCES.*\n[^]*^morris: checked: /m);
		assert.doesNotMatch(run.errors, /not done/);
	});

	test("a failure is told when the session cannot be saved", async () => {
		const at = setup("unsaved");
		commit({ "package.json": script("true") })(at);
		const lock = "if [ -f n ]; then chmod -R a-w $PI_CODING_AGENT_SESSION_DIR/*; fi; touch n; exit 3";
		const run = await session(at, [rewrite(lock), "one"], { id: "s1" });
		assert.match(run.errors, /EACCES/, "the session was locked");
		assert.match(run.errors, /^morris: not done: /m);
		assert.equal(run.exit, 1);
	});

	test("a verdict is given once, and a later question does not repeat it", async () => {
		const run = await session(setup("once", "true"), [WORK, "done", "an answer"], { prompts: ["change", "why?"] });
		assert.deepEqual(plain(run.notes), [PASSED("true")]);
	});

	test("a failure is told before the next job when that job was queued during the check", async () => {
		const at = setup("queued-verdict", "sleep 1; test -f ok");
		const run = await session(at, [WORK, "one", "two", { bash: "touch ok" }, "done"], { queued: { after: "two", message: "SECOND JOB" } });
		assert.deepEqual(plain(run.notes), [TWICE("sleep 1; test -f ok", 1), PASSED("sleep 1; test -f ok")]);
	});
});
