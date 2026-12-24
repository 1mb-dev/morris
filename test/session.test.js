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

	test("a check fixed in the extra turn ends quietly", async () => {
		const at = setup("fixed", "test -f fixed.txt");
		const run = await session(at, [{ bash: "echo x > a.txt" }, "all done", { bash: "touch fixed.txt" }]);
		assert.equal(run.requests.length, 4, run.errors);
		assert.doesNotMatch(run.errors, /not done/);
	});

	test("a passing check and a clean tree say nothing, and an untouched project is not checked", async () => {
		const passing = await session(setup("passing", "true"), [{ bash: "echo x > a.txt" }]);
		assert.equal(passing.requests.length, 2);
		assert.equal(passing.errors, "");
		const untouched = await session(setup("untouched", "exit 1"), ["just an answer"]);
		assert.equal(untouched.requests.length, 1);
		assert.equal(untouched.errors, "");
	});

	test("a dirty tree and a missing check are named at the start", async () => {
		const at = setup("dirty");
		writeFileSync(join(at.project, "mine.txt"), "x");
		const run = await session(at, ["hello"]);
		assert.match(run.errors, /1 uncommitted change/);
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
		assert.equal(run.errors, "");
	});

	test("a pipe that stops reading early is no failure, and the owner's shell need not be bash", async () => {
		const at = setup("early", "true");
		const early = { bash: "if yes | grep -q y; then echo FOUND; fi; yes | head -1 && echo NEXT" };
		const run = await session(at, [early, "ok"]);
		assert.match(last(run.requests[1]), /FOUND.*NEXT/s);
		assert.equal(spawnSync("/bin/dash", ["-c", `${pipefail("a | tail")}echo works`], { encoding: "utf8" }).stdout, "works\n");
	});

	test("the rule for pipes goes by what reads the pipe, not by words elsewhere", () => {
		const stops = [
			"a | head -1", 'x="$(a | head -1)"', "a | /usr/bin/head -1", "a |\nhead -1", "a | \\\n  head -1", "a | # why\n head -1", "a | tail | head -1", "a | { echo b; head -1; }",
			"a | grep -q b", "a | grep -im1 b", "a | grep -l b", "a | LC_ALL=C grep -q b", "a | command grep -q b", "a | A='b c' grep -q d", "a | 2>/dev/null head -1", "a | (cd b; head -1)", "a | rg --quiet b", "a | grep -E 'b|c' -q", 'a | grep "b|c" -q', "a | grep b \\\n -q",
			'x="$(a | tail -1)"; b | grep -q "y"', "a | if grep -q b; then c; fi",
			"a | sed 5q", "a | sed '1d;5q'", "a | sed -n '/b/{p;q;}'", "a | sed '$!q'", "a | sed '/b/q'", "a | sed '/b/Iq'", "a | awk '{print; exit}'", "a | awk '\n{print}\nexit\n'",
			"yes | ./install && b", "yes '' | ./install && b", "cd b && yes 'c d' | ./install", "a | while IFS= read -r b; do echo $b; break; done", "a | while read b; do c || exit 1; done", "npm test",
		];
		for (const text of stops) assert.equal(pipefail(text), "", text);
		const reads = [
			"npm test 2>&1 | tail -5", "npm test|tail", "npm test | grep -E '^ℹ' && echo ok", "npx --yes jest | tail -5", "npm test | grep -E 'fail|yes |read' && echo ok",
			"npm test | while read b; do echo $b; done; exit 1", 'npm test | while read b; do echo "exit $b"; done', "npm test | { read b; sort; }",
			"sed -n 1,2p query.js && npm test | tail", "npm test | sed 's/q/query/' && echo ok", "grep -q a b && npm test | tail", "npm test | awk '/exit/'",
			"git commit -m 'fix head' && npm test | tail", "a || head b; npm test | tail", "cat > a.md <<'E'\n| ok | yes | no |\nE\nnpm test | tail",
		];
		for (const text of reads) assert.notEqual(pipefail(text), "", text);
	});

	test("the rule for pipes does not hang on odd input", () => {
		const began = performance.now();
		for (const piece of ["|a=", "\\\\|a", "a | while x ", "|while "]) pipefail(piece.repeat(100_000 / piece.length));
		assert.ok(performance.now() - began < 5000);
	});
});
