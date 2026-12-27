// Whole Pi sessions in the box, with the installed playbook and a scripted stand-in for the
// model on this machine. Search is off, so nothing leaves it.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { boxed, boxEnv, findPi, profile, stateDirs } from "../../lib/box.js";
import { findPlaybook } from "../../lib/playbook.js";
import { writeSetup } from "../../lib/setup.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));
// In CI nothing skips: a run without the playbook would pass.
export const skip = process.env.CI || existsSync(join(homedir(), ".agents/skills/pb-start")) ? false : "the playbook is not installed";
export const last = (request) => JSON.stringify(request.messages.at(-1));

// Plays the replies in order, then says "done". A reply is text or { text }, { cut: text } for text cut at the token limit, { error: true } for a refused request, a bash command, another tool, or a function that makes one of these from the request.
// `tokens` is what the reply says it used, at a dollar per million, and `out` what it says it wrote.
export async function model(replies) {
	const requests = [];
	const server = createServer((incoming, answer) => {
		let body = "";
		incoming.on("data", (data) => (body += data)).on("end", () => {
			const scripted = replies[requests.length] ?? "done";
			requests.push(JSON.parse(body));
			const reply = typeof scripted === "function" ? scripted(requests.at(-1)) : scripted;
			if (reply.error) return answer.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"refused"}}');
			const [tool, input] = reply.bash ? ["bash", { command: reply.bash }] : [reply.tool, reply.input];
			const call = tool && [{ index: 0, id: `call${requests.length}`, type: "function", function: { name: tool, arguments: JSON.stringify(input) } }];
			const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			const used = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "stub", choices: [], usage: { prompt_tokens: reply.tokens ?? 0, completion_tokens: reply.out ?? 0, total_tokens: reply.tokens ?? 0 } })}\n\n`;
			answer.writeHead(200, { "content-type": "text/event-stream" });
			answer.end(`${chunk(call ? { role: "assistant", tool_calls: call } : { role: "assistant", content: reply.cut ?? reply.text ?? reply })}${chunk({}, call ? "tool_calls" : (reply.cut ? "length" : "stop"))}${used}data: [DONE]\n\n`);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { requests, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.closeAllConnections() || server.close() };
}

export function setup(name, check, { repo = true } = {}) {
	const base = join(root, name);
	const project = join(base, "project");
	mkdirSync(project, { recursive: true });
	const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
	if (!repo) return { base, project };
	git("init", "-q", "-b", "main");
	git("config", "user.name", "a");
	git("config", "user.email", "a@example.com");
	if (check) git("config", "morris.check", check);
	git("commit", "-q", "--allow-empty", "-m", "start");
	return { base, project, git };
}

// `queued` is a message sent while the check after the reply `queued.after` still runs.
// `abortWhen` is a file: Escape is pressed once it exists.
// `gate` is what a stand-in for the push gate answers to every tool call.
// `id` saves the session, so a later call with the same id resumes it.
// Runs a session, sending each prompt once the one before has settled. `confirm` answers the push gate's question; without it there is no one to ask.
export async function session(at, replies, { confirm, prompts = ["go"], queued, cwd = at.project, id, args: extra = [], abortWhen, gate } = {}) {
	const playbook = findPlaybook();
	if (gate) {
		playbook.gate = join(at.base, "pi-gate.js");
		writeFileSync(playbook.gate, `export default (pi) => pi.on("tool_call", () => ({ block: true, reason: ${JSON.stringify(gate)} }));`);
		playbook.readFiles = [...playbook.readFiles, playbook.gate];
	}
	const stub = await model(replies);
	const state = stateDirs(join(at.base, "state"));
	// The model is swapped with the owner's settings file alone; models.json only describes the stand-in.
	writeFileSync(join(state.root, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }));
	writeFileSync(join(state.agent, "models.json"), JSON.stringify({ providers: { stub: { baseUrl: stub.url, api: "openai-completions", apiKey: "none", models: [{ id: "stub", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] } } }));
	writeSetup(state, playbook);
	const box = { state, project: at.project, pi: findPi(), readFiles: playbook.readFiles };
	const rpc = confirm !== undefined || prompts.length > 1 || queued !== undefined || abortWhen !== undefined;
	const queue = [...prompts];
	const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
	const next = () => (queue.length ? send({ type: "prompt", message: queue.shift() }) : child.stdin.end());
	const [command, args] = boxed(profile(box), [process.execPath, box.pi.cli, "--no-mcp", ...extra, ...(id ? ["--session-id", id] : ["--no-session"]), ...(rpc ? ["--mode", "rpc"] : ["--print", queue[0]])]);
	const child = spawn(command, args, { cwd, env: { ...boxEnv(box), PI_OFFLINE: "1" }, timeout: 120_000 });
	let output = "";
	let errors = "";
	const asked = [];
	const notes = [];
	const levels = [];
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
				send({ type: "extension_ui_response", id: event.id, confirmed: confirm });
			}
			if (queued && event.type === "message_end" && JSON.stringify(event.message.content).includes(queued.after)) {
				setTimeout(() => send({ type: "prompt", message: queued.message, streamingBehavior: "followUp" }), 200);
			}
			if (event.method === "notify") {
				notes.push(event.message);
				levels.push(event.notifyType);
			}
			if (event.type === "agent_settled") next();
		}
	});
	const watch = abortWhen && setInterval(() => {
		if (!existsSync(abortWhen)) return;
		clearInterval(watch);
		send({ type: "abort" });
	}, 100);
	if (rpc) next();
	else child.stdin.end();
	const exit = await closed;
	clearInterval(watch);
	stub.close();
	return { exit, output, errors, asked, notes, levels, requests: stub.requests };
}
