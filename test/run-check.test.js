import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { runCheck, runGroup } from "../agent/run-check.js";

const run = (command, timeoutMs = 10_000) => runCheck(command, { cwd: tmpdir(), timeoutMs });
const alive = (seconds) => spawnSync("/usr/bin/pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;

test("a check that runs too long is stopped with everything it started", async () => {
	const { done } = run("sleep 41.17 & sleep 41.17; true", 300);
	assert.equal((await done).ended, "timeout");
	assert.equal(alive("41.17"), false);
});

test("a check can be stopped", async () => {
	const { done, stop } = run("sleep 41.19; true");
	setTimeout(stop, 200);
	assert.equal((await done).ended, "stopped");
	assert.equal(alive("41.19"), false);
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
