// What the launcher says and refuses, run as the owner would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers/session.js";

const MORRIS = join(import.meta.dirname, "../bin/morris.js");
const morris = (at, ...args) => spawnSync(process.execPath, [MORRIS, ...args], { cwd: at.project, encoding: "utf8", env: { ...process.env, MORRIS_DIR: join(at.base, "state") } });

test("flags that undo what was just checked are refused, and only as flags", () => {
	const at = setup("flags");
	for (const flag of ["--no-extensions", "-ne", "--no-skills", "-ns", "--no-context-files", "-nc", "--approve", "-a", "--agent-dir"]) {
		const { status, stdout, stderr } = morris(at, "--print", "job", flag);
		assert.deepEqual([status, stdout], [1, ""], flag);
		assert.match(stderr, new RegExp(`^morris: ${flag} .*: leave it out\n$`));
	}
	const version = morris(at, "--version", "--", "-ne");
	assert.equal(version.status, 0, version.stderr);
});

test("help is not a job for the model", () => {
	const at = setup("help");
	for (const word of ["help", "--help", "-h"]) {
		const { status, stdout } = morris(at, word);
		assert.equal(status, 0);
		assert.match(stdout, /^Usage: morris /);
		assert.match(stdout, /--print "job"/);
	}
});
