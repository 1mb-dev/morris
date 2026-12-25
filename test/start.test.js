// What the launcher says and refuses, run as the owner would.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { findPi, stateDirs } from "../lib/box.js";
import { findPlaybook } from "../lib/playbook.js";
import { EXTENSION, writeSetup } from "../lib/setup.js";
import { model, session, setup, skip } from "./helpers/session.js";

const MORRIS = join(import.meta.dirname, "../bin/morris.js");
const PROBE = join(import.meta.dirname, "../lib/playbook-probe.js");
const morris = (at, ...args) => spawnSync(process.execPath, [MORRIS, ...args], { cwd: at.project, encoding: "utf8", env: { ...process.env, MORRIS_DIR: join(at.base, "state") } });

// morris itself, on a scripted stand-in for the model.
async function scripted(at, replies) {
	const stub = await model(replies);
	const state = stateDirs(join(at.base, "state"));
	writeFileSync(join(state.root, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }));
	writeFileSync(join(state.agent, "models.json"), JSON.stringify({ providers: { stub: { baseUrl: stub.url, api: "openai-completions", apiKey: "none", models: [{ id: "stub" }] } } }));
	return { stub, state };
}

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

describe("a start", { concurrency: 3, skip }, () => {
	for (const [name, check, line] of [["names", "make lint", "check: `make lint`"], ["none", "", "check: none found"]]) {
		test(`check says which check will run: ${name}`, () => {
			const { status, stdout, stderr } = morris(setup(`check-${name}`, check), "check");
			assert.equal(status, 0, stderr);
			assert.ok(stdout.split("\n").some((text) => text.startsWith(line)), stdout);
		});
	}

	test("a talk opens with the box and the check, and a print job does not", async () => {
		const at = setup("opens", "true");
		const line = `morris: boxed to ${at.project}, check: \`true\``;
		const talk = await session(at, ["hello"], { prompts: ["a", "b"] });
		assert.equal(talk.notes.filter((note) => note === line).length, 1, JSON.stringify(talk.notes));
		assert.equal((await session(at, ["hello"])).errors.includes("boxed to"), false);
	});

	test("the agent does not start on morris's folder without the box", () => {
		const at = setup("unboxed", "true");
		const state = stateDirs(join(at.base, "state"));
		const playbook = findPlaybook();
		writeSetup(state, playbook);
		const plan = { piRoot: findPi().root, cwd: at.project, agentDir: state.agent, commands: [], gate: playbook.gate, extension: EXTENSION };
		// Pi's loader alone, no session: nothing could reach a model.
		for (const env of [{ PI_CODING_AGENT_DIR: state.agent }, {}]) {
			const { status, stdout, stderr } = spawnSync(process.execPath, [PROBE, JSON.stringify(plan)], { cwd: at.project, encoding: "utf8", env: { PATH: process.env.PATH, HOME: at.base, ...env } });
			assert.deepEqual([status, stdout], [1, ""], stderr);
			assert.match(stderr, /^morris: this would start the agent outside the box/m);
		}
	});

	for (const [name, sent, ends, seen, said] of [
		["stays open and silent", "", false, "hello", /^morris: nothing came in on stdin/m],
		["brings text", "PIPED TEXT", true, "PIPED TEXT", /^(?!.*nothing came in)/s],
		["is closed", "", true, "hello", /^(?!.*nothing came in)/s],
	]) {
		test(`a print job whose stdin ${name} runs`, async () => {
			const at = setup(`stdin-${name.replaceAll(" ", "-")}`, "true");
			const { stub, state } = await scripted(at, ["ALPHA"]);
			const child = spawn(process.execPath, [MORRIS, "--no-mcp", "--print", "hello"], { cwd: at.project, env: { ...process.env, MORRIS_DIR: state.root }, timeout: 40_000 });
			let out = "";
			let errors = "";
			child.stdout.on("data", (data) => (out += data));
			child.stderr.on("data", (data) => (errors += data));
			if (sent) child.stdin.write(sent);
			if (ends) child.stdin.end();
			const code = await new Promise((resolve) => child.on("close", resolve));
			stub.close();
			assert.deepEqual([code, out.trim()], [0, "ALPHA"], errors);
			assert.match(JSON.stringify(stub.requests[0].messages.at(-1)), new RegExp(seen));
			assert.match(errors, said);
		});
	}

	test("leaving a talk names the way back into the box, last", async () => {
		const at = setup("leaving", "true");
		const { stub, state } = await scripted(at, ["ALPHA"]);
		const script = `set timeout 60\nspawn {${process.execPath}} {${MORRIS}} --no-mcp hello\nexpect ALPHA\nsleep 2\nsend "\\004"\nexpect eof\n`;
		const child = spawn("/usr/bin/expect", ["-c", script], { cwd: at.project, env: { ...process.env, TERM: "xterm-256color", MORRIS_DIR: state.root } });
		let out = "";
		child.stdout.on("data", (data) => (out += data));
		await new Promise((resolve) => child.on("close", resolve));
		stub.close();
		assert.match(out, /To resume this session/, out.slice(-800));
		assert.equal(out.trimEnd().split(/\r?\n/).at(-1), `To go on in the box: node ${MORRIS} -c`);
	});
});
