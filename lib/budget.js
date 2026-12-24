// Counts what is sent before the first message. Pi runs in the box with a throwaway folder and
// a dummy key, its model provider pointed at a server on this machine that records the request.
// Nothing reaches a model. Exa is asked for its tool list, as at every start.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boxed, boxEnv, profile, stateDirs } from "./box.js";
import { ownSettings, writeSetup } from "./setup.js";

export const BUDGET = 5_000;
const TIMEOUT_MS = 45_000;
const FIRST_MESSAGE = "pitter-first-message";
// Characters over four: an estimate, to be checked against the provider's own count.
const tokens = (text) => Math.ceil(text.length / 4);

function texts(value) {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(texts).join("\n");
	return value && typeof value === "object" ? texts(value.text ?? value.content ?? value.parts ?? "") : "";
}

// Splits a request into named parts. Works on the shapes the common chat APIs use.
export function measure(request, instructions) {
	const messages = request.messages ?? request.input ?? request.contents ?? [];
	const prompt = [request.system, request.instructions, request.systemInstruction, ...messages.map((message) => message.content ?? message.parts)]
		.map(texts).join("\n").replace(FIRST_MESSAGE, "").trim();
	const skills = prompt.match(/<(available_)?skills>[\s\S]*<\/(available_)?skills>/)?.[0] ?? "";
	const tools = (request.tools ?? []).map((tool) => ({ name: tool.function?.name ?? tool.name, size: tokens(JSON.stringify(tool)) }));
	const own = prompt.includes(instructions.trim()) ? instructions.trim() : "";
	const toolSize = tools.reduce((sum, tool) => sum + tool.size, 0);
	return {
		parts: { "AGENTS.md": tokens(own), "playbook skills": tokens(skills), "Pi's own prompt": tokens(prompt) - tokens(own) - tokens(skills), [`tools: ${tools.map((tool) => tool.name).join(", ")}`]: toolSize },
		tools: tools.map((tool) => tool.name),
		total: tokens(prompt) + toolSize,
	};
}

export async function capture(box, playbook) {
	const base = mkdtempSync(join(tmpdir(), "pt-"));
	let child;
	const server = createServer();
	try {
		const state = stateDirs(join(base, "s"));
		const project = join(base, "p");
		mkdirSync(project);
		writeFileSync(join(state.root, "settings.json"), JSON.stringify(ownSettings(box.state)));
		writeFileSync(join(state.root, "AGENTS.md"), readFileSync(join(box.state.agent, "AGENTS.md")));
		writeSetup(state, playbook);
		const request = new Promise((resolve) => {
			server.on("request", (incoming, answer) => {
				let body = "";
				incoming.on("data", (data) => (body += data)).on("end", () => {
					answer.writeHead(400).end("{}");
					if (body.includes(FIRST_MESSAGE)) resolve(JSON.parse(body));
				});
			});
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { defaultProvider } = ownSettings(box.state);
		const provider = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "none" };
		writeFileSync(join(state.agent, "models.json"), JSON.stringify({ providers: { [defaultProvider]: provider } }));

		const inner = { ...box, state, project: realpathSync.native(project) };
		const [command, args] = boxed(profile(inner), [process.execPath, box.pi.cli, "--print", "--no-session", FIRST_MESSAGE]);
		let errors = "";
		child = spawn(command, args, { cwd: project, env: { ...boxEnv(inner), PI_OFFLINE: "1" }, stdio: ["ignore", "ignore", "pipe"] });
		child.stderr.on("data", (data) => (errors += data));
		const ended = new Promise((_, reject) => {
			child.on("close", () => setTimeout(() => reject(new Error(`Pi sent no request to count: ${errors.trim().slice(0, 500)}`)), 200));
			setTimeout(() => reject(new Error("Pi sent no request to count in time")), TIMEOUT_MS).unref();
		});
		return await Promise.race([request, ended]);
	} finally {
		child?.kill();
		server.closeAllConnections();
		server.close();
		rmSync(base, { recursive: true, force: true });
	}
}
