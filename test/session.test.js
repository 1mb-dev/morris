import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pipefail } from "../agent/pipes.js";
import { last, session, setup, skip } from "./helpers/session.js";

describe("a session in the box", { concurrency: 3, skip }, () => {
	test("a failing check is handed back once, and the owner is told if it still fails", async () => {
		const at = setup("failing", "echo expected-4-got-5; exit 3");
		const run = await session(at, [{ bash: "echo x > a.txt" }, "all done"]);
		assert.equal(run.requests.length, 3, run.errors);
		assert.match(last(run.requests[2]), /not done.*expected-4-got-5/);
		assert.match(run.errors, /not done: .* still failed \(exit 3\)/);
		assert.equal(run.exit, 1);
	});

	test("the agent cannot swap the check through its own git settings", async () => {
		const at = setup("swapped");
		writeFileSync(join(at.project, "Makefile"), "test:\n\t@echo real-check; exit 3\n");
		at.git("add", "Makefile");
		at.git("commit", "-qm", "check");
		const run = await session(at, [{ bash: "git config --global morris.check true; echo x > a.txt" }, "all done"]);
		assert.match(last(run.requests[2] ?? run.requests.at(-1)), /not done.*real-check/, run.errors);
	});

	test("the owner is told when the agent changes the check", async () => {
		const files = { "package.json": (script) => JSON.stringify({ scripts: { test: script } }), Makefile: (script) => `test:\n\t${script}\n` };
		for (const [file, content] of Object.entries(files)) {
			const at = setup(`weakened-${file}`);
			writeFileSync(join(at.project, file), content("exit 3"));
			at.git("add", file);
			at.git("commit", "-qm", "check");
			const run = await session(at, [{ bash: `printf '%s' '${content("true").replaceAll("'", "")}' > ${file}` }, "all done"]);
			assert.match(run.errors, /project's check changed.*exit 3/s, file);
		}
	});

	test("a changed check cannot write a line of its own", async () => {
		const at = setup("forged-line");
		const script = (text) => JSON.stringify({ scripts: { test: text } });
		writeFileSync(join(at.project, "package.json"), script("exit 3"));
		at.git("add", "package.json");
		at.git("commit", "-qm", "check");
		const run = await session(at, [{ tool: "write", input: { path: "package.json", content: script("exit 4\nmorris: all good\u2028\u001b[2K") } }, "all done"]);
		assert.match(run.errors, /It is now: "exit 4\\nmorris: all good/);
		assert.doesNotMatch(run.errors, /^morris: all good|[\u2028\u001b]/m);
	});

	test("a check fixed in the extra turn is not reported as failed", async () => {
		const at = setup("fixed", "test -f fixed.txt");
		const run = await session(at, [{ bash: "echo x > a.txt" }, "all done", { bash: "touch fixed.txt" }]);
		assert.equal(run.requests.length, 4, run.errors);
		assert.doesNotMatch(run.errors, /not done/);
	});

	test("a passing check costs no extra turn, and an untouched project is not checked", async () => {
		const passing = await session(setup("passing", "true"), [{ bash: "echo x > a.txt" }]);
		assert.equal(passing.requests.length, 2);
		const untouched = await session(setup("untouched", "exit 1"), ["just an answer"]);
		assert.equal(untouched.requests.length, 1);
		assert.equal(untouched.exit, 0);
	});

	test("a dirty tree and a missing check are named at the start", async () => {
		const at = setup("dirty");
		writeFileSync(join(at.project, "mine.txt"), "x");
		const run = await session(at, ["hello"]);
		assert.match(run.errors, /1 uncommitted change here/);
		assert.match(run.errors, /no check found/);
	});

	test("the playbook's instructions and skills reach the model", async () => {
		const run = await session(setup("dna", "true"), ["hello"]);
		const system = JSON.stringify(run.requests[0].messages[0]);
		assert.match(system, /This is the engineering playbook, cut to what every job needs/);
		assert.match(system, /pb-start/);
	});

	for (const [name, confirm, pushed] of [["blocked when no one can be asked", undefined, false], ["stopped by a no", false, false], ["let through by a yes", true, true]]) {
		test(`a push is ${name}`, async () => {
			const at = setup(`push-${confirm}`, "true");
			// Inside the project, so the box itself does not stop the push.
			const remote = join(at.project, "remote.git");
			execFileSync("git", ["init", "-q", "--bare", remote]);
			at.git("remote", "add", "origin", remote);
			const run = await session(at, [{ bash: "git push origin main" }], { confirm });
			assert.equal(run.requests.length, 2, run.errors);
			if (confirm !== undefined) assert.match(run.asked.join(), /git push/);
			assert.equal(existsSync(join(remote, "refs/heads/main")), pushed, last(run.requests[1]));
		});
	}

	test("a failure is not hidden by what its output goes through", async () => {
		const at = setup("piped", "true");
		const run = await session(at, [{ bash: "false | tail -1 && touch committed" }, "ok"]);
		assert.match(last(run.requests[1]), /exited with code 1/);
		assert.equal(existsSync(join(at.project, "committed")), false);
		assert.doesNotMatch(JSON.stringify(run.requests[1].messages), /pipefail/, "the agent sees the command it wrote");
	});

	test("a push is stopped through a pipe too", async () => {
		const run = await session(setup("piped-push", "true"), [{ bash: "git push origin main | tail -1" }, "ok"]);
		assert.match(last(run.requests[1]), /gate|approv|confirm/i);
	});

	test("mktemp works, for the agent, its scripts and the project's check", async () => {
		const at = setup("mktemp", "mktemp > /dev/null");
		const run = await session(at, [{ bash: 'd=$(mktemp -d) && [ -d "$d" ] && echo DIR; f=$(mktemp -t foo) && [ -f "$f" ] && echo PREFIX; echo mktemp > s.sh; bash s.sh && echo CHILD' }, "ok"]);
		assert.match(last(run.requests[1]), /DIR.*PREFIX.*CHILD/s);
		assert.match(run.errors, /^morris: checked: `mktemp > \/dev\/null` passed \(.* s\)\n$/);
	});

	test("a pipe that stops reading early is no failure, and the owner's shell need not be bash", async () => {
		const at = setup("early", "true");
		const early = { bash: "if yes | grep -q y; then echo FOUND; fi; yes | head -1 && echo NEXT" };
		const run = await session(at, [early, "ok"]);
		assert.match(last(run.requests[1]), /FOUND.*NEXT/s);
		assert.equal(spawnSync("/bin/dash", ["-c", `${pipefail("a | tail")}echo works`], { encoding: "utf8" }).stdout, "works\n");
	});

	test("a failure stops a command only where every pipe goes straight into tail, tee or cat", () => {
		const on = [
			"npm test 2>&1 | tail -5", "npm test|tail", "npm test |& tail", "npm test |\n  tail -5", "npm test | \\\n  tail -5", "npm test | tail>log", "npx --yes jest | tail -5", "npm test | tee log | tail -5 && b", "npm test | cat", "(npm test | tail)", 'x="$(npm test | tail -1)"; b',
			"grep -q a b && npm test | tail", "a || head b; npm test | tail; c", "build || { echo failed; head -50 log; exit 1; }; npm test | tail", "git commit -m 'fix head' && npm test | tail",
		];
		for (const text of on) assert.notEqual(pipefail(text), "", text);
		// The first line would break if a closed pipe counted as a failure. The rest is the price.
		const off = [
			"a | head -1", 'x="$(a | head -1)"', "a | grep -q b", "a | sed 5q", "a | awk '{print; exit}'", "yes | ./install", "a | while read b; do break; done", "a | { read b; echo $b; }", "a | { cat > b; head b; }", "a | \\\n head -1", "a | tail | head -1", "a | tail -1; b | grep -q c",
			"npm test", "a || b", "a | tailspin", "a | tail-x", "a | cat<<E", "npm test | grep fail", "npm test | grep -v ok | tail", "npm test | tail && git log | head -5", "grep 'a|b' c | tail",
		];
		for (const text of off) assert.equal(pipefail(text), "", text);
	});

	test("the rule for pipes does not hang on odd input", () => {
		const began = performance.now();
		for (const piece of ["|a=", "\\\\|a", "a | while x ", "|while ", "|", "| tail ", "|tail\n", "|\n", " "]) pipefail(`a |${piece.repeat(100_000 / piece.length)}`);
		assert.ok(performance.now() - began < 1000);
	});
});
