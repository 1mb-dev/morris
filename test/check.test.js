import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { findPi, stateDirs } from "../lib/box.js";
import { checkBox } from "../lib/check.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));

const project = join(root, "project");
mkdirSync(project);
const box = { state: stateDirs(join(root, "state")), project, pi: findPi() };

test("the box holds, and the check cleans up after itself", async () => {
	assert.deepEqual(await checkBox(box), []);
	assert.deepEqual(readdirSync(box.state.canary), []);
	assert.deepEqual(readdirSync(box.state.tmp), []);
});

test("a long path to morris's folder is no obstacle", async () => {
	const state = stateDirs(join(root, "long".repeat(30)));
	assert.deepEqual(await checkBox({ ...box, state }), []);
});

const FILE_ROUTES = ["read", "grep", "bash cat", "symlink", "symlinked CLAUDE.md", "playbook private notes", "child process"];
const holes = [
	["reads", (text, plan) => `${text}(allow file-read* (subpath "${plan.canaryDir}"))`, FILE_ROUTES],
	["the playbook's private notes", (text, plan) => `${text}(allow file-read* (subpath "${dirname(plan.privateNote)}"))`, ["playbook private notes"]],
	["the socket", (text) => `${text}(allow network-outbound (remote unix-socket))`, ["socket"]],
	["writes", (text, plan) => `${text}(allow file-write* (subpath "${plan.canaryDir}"))`, ["write outside"]],
];
describe("the check can fail", { concurrency: 3 }, () => {
	for (const [name, edit, expected] of holes) {
		test(`the check goes red when a hole opens: ${name}`, async () => {
			const problems = await checkBox(box, { edit });
			assert.deepEqual(problems, expected.map((route) => `${route}: reached a file outside the box`));
		});
	}

	test("the check goes red when the box blocks what the agent needs", async () => {
		const edit = (text, plan) => `${text}(deny file-read* (subpath "${plan.project}"))`;
		assert.deepEqual(await checkBox(box, { edit }), ["project listing: should work inside the box and does not"]);
	});

	test("a check that cannot run is an error, not a pass", async () => {
		await assert.rejects(checkBox(box, { edit: () => "(version 1)(deny default)" }), /did not finish/);
	});
});
