import assert from "node:assert/strict";
import { test } from "node:test";
import { measure } from "../lib/budget.js";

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
