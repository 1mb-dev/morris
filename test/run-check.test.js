import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { runCheck } from "../agent/run-check.js";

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
