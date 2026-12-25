import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findPi, stateDirs } from "../lib/box.js";
import { findPlaybook } from "../lib/playbook.js";
import { writeSetup } from "../lib/setup.js";
import { capture, measure } from "./helpers/budget.js";
import { setup, skip } from "./helpers/session.js";

const BUDGET = 5_000; // tokens sent before the first message
const SEARCH = 400; // what the search tool takes, for a run that cannot reach Exa for its description

const tool = { type: "function", function: { name: "read", description: "x".repeat(400) } };

test("every part of a request is counted, except the first message", () => {
	const system = `base ${"b".repeat(395)}\nRULES\n<available_skills>${"s".repeat(400)}</available_skills>`;
	const request = { messages: [{ role: "system", content: system }, { role: "user", content: [{ type: "text", text: "morris-first-message" }] }], tools: [tool] };
	const { parts, tools, total } = measure(request, "RULES\n");
	assert.deepEqual(tools, ["read"]);
	assert.equal(parts["AGENTS.md"], 2);
	assert.ok(parts["playbook skills"] > 100);
	assert.equal(Object.values(parts).reduce((sum, size) => sum + size), total);
	assert.ok(total > 300 && total < 340, String(total));
});

test("a system prompt outside the messages is counted too", () => {
	const count = (request) => measure({ messages: [], ...request }, "").total;
	assert.equal(count({ system: [{ type: "text", text: "x".repeat(400) }] }), 100);
	assert.equal(count({ instructions: "x".repeat(400) }), 100);
	assert.equal(count({ systemInstruction: { parts: [{ text: "x".repeat(400) }] } }), 100);
});

test("what is sent before the first message fits the budget", { skip }, async () => {
	const at = setup("budget");
	const playbook = findPlaybook();
	const box = { state: stateDirs(join(at.base, "state")), project: at.project, pi: findPi(), readFiles: playbook.readFiles };
	writeSetup(box.state, playbook);
	const instructions = readFileSync(join(box.state.agent, "AGENTS.md"), "utf8");
	const { parts, tools, total } = measure(await capture(box, playbook), instructions);
	assert.ok(parts["AGENTS.md"] > 500 && parts["playbook skills"] > 500, JSON.stringify(parts));
	assert.ok(tools.includes("fresh_review"), JSON.stringify(tools));
	const searched = tools.some((name) => name.includes("web_search"));
	assert.ok(total + (searched ? 0 : SEARCH) <= BUDGET, `${total} tokens: ${JSON.stringify(parts)}`);
});
