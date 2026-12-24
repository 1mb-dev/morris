// Whole Pi sessions in the box, with the installed playbook and a scripted stand-in for the
// model on this machine. Search is off, so nothing leaves it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { boxed, boxEnv, findPi, profile, stateDirs } from "../lib/box.js";
import { findPlaybook } from "../lib/playbook.js";
import { writeSetup } from "../lib/setup.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));
const skip = existsSync(join(homedir(), ".agents/skills/pb-start")) ? false : "the playbook is not installed";

// Plays the replies in order, then says "done". A reply is text, or a bash command to call.
async function model(replies) {
	const requests = [];
	const server = createServer((incoming, answer) => {
		let body = "";
		incoming.on("data", (data) => (body += data)).on("end", () => {
			const reply = replies[requests.length] ?? "done";
			requests.push(JSON.parse(body));
			const call = reply.bash && [{ index: 0, id: `call${requests.length}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: reply.bash }) } }];
			const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			answer.writeHead(200, { "content-type": "text/event-stream" });
			answer.end(`${chunk(call ? { role: "assistant", tool_calls: call } : { role: "assistant", content: reply })}${chunk({}, call ? "tool_calls" : "stop")}data: [DONE]\n\n`);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { requests, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.closeAllConnections() || server.close() };
}

function setup(name, check) {
	const base = join(root, name);
	const project = join(base, "project");
	mkdirSync(project, { recursive: true });
	const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "a");
	git("config", "user.email", "a@example.com");
	if (check) git("config", "pitter.check", check);
	git("commit", "-q", "--allow-empty", "-m", "start");
	return { base, project, git };
}

// Runs a session. `confirm` answers the push gate's question; without it there is no one to ask.
async function session(at, replies, { confirm } = {}) {
	const playbook = findPlaybook();
	const stub = await model(replies);
	const state = stateDirs(join(at.base, "state"));
	// The model is swapped with the owner's settings file alone; models.json only describes the stand-in.
	writeFileSync(join(state.root, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }));
	writeFileSync(join(state.agent, "models.json"), JSON.stringify({ providers: { stub: { baseUrl: stub.url, api: "openai-completions", apiKey: "none", models: [{ id: "stub" }] } } }));
	writeSetup(state, playbook);
	const box = { state, project: at.project, pi: findPi(), readFiles: playbook.readFiles };
	const rpc = confirm !== undefined;
	const [command, args] = boxed(profile(box), [process.execPath, box.pi.cli, "--no-mcp", "--no-session", ...(rpc ? ["--mode", "rpc"] : ["--print", "go"])]);
	const child = spawn(command, args, { cwd: at.project, env: { ...boxEnv(box), PI_OFFLINE: "1" }, timeout: 45_000 });
	let output = "";
	let errors = "";
	const asked = [];
	const closed = new Promise((resolve) => child.on("close", resolve));
	child.stderr.on("data", (data) => (errors += data));
	let pending = "";
	child.stdout.on("data", (data) => {
		output += data;
		if (!rpc) return;
		const lines = (pending + data).split("\n");
		pending = lines.pop();
		for (const line of lines.filter(Boolean)) {
			const event = JSON.parse(line);
			if (event.type === "extension_ui_request" && event.method === "confirm") {
				asked.push(`${event.title} ${event.message}`);
				child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, confirmed: confirm })}\n`);
			}
			if (event.type === "agent_settled") child.stdin.end();
		}
	});
	if (rpc) child.stdin.write(`${JSON.stringify({ type: "prompt", message: "go" })}\n`);
	else child.stdin.end();
	await closed;
	stub.close();
	return { output, errors, asked, requests: stub.requests };
}

const last = (request) => JSON.stringify(request.messages.at(-1));

describe("a session in the box", { concurrency: 3, skip }, () => {
	test("a failing check is handed back once, and the owner is told if it still fails", async () => {
		const at = setup("failing", "echo expected-4-got-5; exit 3");
		const run = await session(at, [{ bash: "echo x > a.txt" }, "all done"]);
		assert.equal(run.requests.length, 3, run.errors);
		assert.match(last(run.requests[2]), /not done.*expected-4-got-5/);
		assert.match(run.errors, /not done: .* still failed \(exit 3\)/);
	});

	test("the agent cannot swap the check through its own git settings", async () => {
		const at = setup("swapped");
		writeFileSync(join(at.project, "Makefile"), "test:\n\t@echo real-check; exit 3\n");
		at.git("add", "Makefile");
		at.git("commit", "-qm", "check");
		const run = await session(at, [{ bash: "git config --global pitter.check true; echo x > a.txt" }, "all done"]);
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
			assert.match(run.errors, /changed the project's check.*exit 3/s, file);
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
});
