import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCheck, runGroup } from "../agent/run-check.js";

const run = (command, timeoutMs = 10_000) => runCheck(command, { cwd: tmpdir(), timeoutMs });
const alive = (seconds) => spawnSync("/usr/bin/pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;

test("a check that runs too long is stopped with everything it started", async () => {
	const nap = `41.17${process.pid}`;
	const { done } = run(`sleep ${nap} & sleep ${nap}; true`, 300);
	assert.equal((await done).ended, "timeout");
	assert.equal(alive(nap), false);
});

test("a check can be stopped", async () => {
	const nap = `41.19${process.pid}`;
	const { done, stop } = run(`sleep ${nap}; true`);
	setTimeout(stop, 200);
	assert.equal((await done).ended, "stopped");
	assert.equal(alive(nap), false);
});

test("a failure on one stream is not pushed out by noise on the other", async () => {
	const result = await run("echo REAL-FAILURE; for i in $(seq 200); do echo 'warning noise line' >&2; done; exit 4").done;
	assert.equal(result.ended, "failed");
	assert.equal(result.code, 4);
	assert.match(result.output, /REAL-FAILURE/);
	assert.match(result.output, /noise/);
});

test("a check has no terminal to write over, and a passing one says so", async () => {
	assert.equal((await run("echo x > /dev/tty").done).ended, "failed");
	assert.equal((await run("true").done).ended, "passed");
});

test("a pipe does not hide the tests' failure from the check", async () => {
	for (const reader of ["tee /dev/null", "tail -3", "cat"]) {
		assert.equal((await run(`(exit 3) | ${reader}`).done).code, 3, reader);
		assert.equal((await run(`true | ${reader}`).done).ended, "passed", reader);
	}
	// head stops reading early, and the command before it dies of that, which is no failure.
	assert.equal((await run("yes | head -1").done).ended, "passed");
});

test("a make target that ran nothing, since a file or folder has its name, is no pass", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "mk-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const make = (text, command) => {
		writeFileSync(join(cwd, "Makefile"), text);
		return runCheck(command, { cwd, timeoutMs: 10_000 }).done;
	};
	const failing = "test:\n\t@exit 1\n";
	assert.equal((await make(failing, "make test")).ended, "failed");
	mkdirSync(join(cwd, "test"));
	const skipped = await make(failing, "make test");
	assert.equal(skipped.ended, "skipped");
	assert.match(skipped.output, /up to date/);
	assert.equal((await make(failing, "make test && for i in $(seq 200); do echo a line of lint output; done")).ended, "skipped", "far back in the output");
	assert.equal((await make(failing, "make test; exit 3")).code, 3);
	assert.equal((await make(failing, "make test; exit 3")).ended, "failed");
	const slow = runCheck("make test; sleep 5", { cwd, timeoutMs: 10_000 });
	setTimeout(slow.stop, 500);
	assert.equal((await slow.done).ended, "stopped");
	assert.equal((await run(`printf "gmake: 'check' is "; sleep 0.2; echo "up to date."`).done).ended, "skipped", "GNU make 4, in two pieces");
	assert.equal((await make(`.PHONY: test\n${failing}`, "make test")).ended, "failed");
	// Nothing left to do, and a target of another name, are no sign of a skipped check.
	assert.equal((await make("check: a\na:\n\t@touch a\n", "make check && make check")).ended, "passed");
	assert.equal((await make("a:\n\t@touch a\n", "make a && true")).ended, "passed");
});

test("a program with a grace period can clean up, and is killed if it does not end", async () => {
	const options = { cwd: tmpdir(), timeoutMs: 10_000, graceMs: 300 };
	const polite = runGroup("bash", ["-c", "trap 'echo cleaned; exit' TERM; while :; do sleep 0.05; done"], options);
	const deaf = runGroup("bash", ["-c", "trap '' TERM; while :; do sleep 0.05; done"], options);
	setTimeout(() => [polite, deaf].forEach(({ stop }) => stop()), 300);
	assert.match((await polite.done).output, /cleaned/);
	assert.equal((await deaf.done).ended, "stopped");
});

test("a stopped program leaves nothing of its group behind, even when it ends first", async () => {
	const nap = `sleep 44.${process.pid}`;
	const { done, stop } = runGroup("bash", ["-c", `(trap '' TERM; exec ${nap}) & sleep 9`], { cwd: tmpdir(), timeoutMs: 10_000, graceMs: 2_000 });
	setTimeout(stop, 300);
	await done;
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.notEqual(spawnSync("/usr/bin/pgrep", ["-f", `^${nap}$`]).status, 0);
});

test("a group that has just died, which macOS answers with EPERM, counts as stopped", async (t) => {
	const kill = process.kill.bind(process);
	t.mock.method(process, "kill", (pid, name) => {
		kill(pid, name);
		throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
	});
	const { done, stop } = run("sleep 9");
	assert.doesNotThrow(() => stop());
	assert.equal((await done).ended, "stopped");
});
