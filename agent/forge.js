// What morris holds a forge arc to. test/forge.test.js fails if pb-forge stops saying so.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// The Self-gate finders that pb-forge marks "Always".
export const FINDERS = ["pb-review", "pb-preflight"];

// The playbook command files this session's tool calls named, going by the calls themselves.
export function opened(entries) {
	const names = new Set();
	for (const { message } of entries) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content.filter((part) => part.type === "toolCall")) {
			for (const [, name] of JSON.stringify(part.arguments).matchAll(/\/commands\/[a-z-]+\/(pb-[a-z0-9-]+)\.md/g)) names.add(name);
		}
	}
	return names;
}

export const unopenedFinders = (files) => (files.has("pb-forge") ? FINDERS.filter((name) => !files.has(name)) : []);

// A record counts whichever deliverable it is for, which morris cannot tell. An archived one
// counts only if it was moved there after `since`, or every arc after the first would pass. An
// archived one that cannot be read does not count.
export function hasRecord(root, since) {
	const attempt = (read, otherwise) => {
		try {
			return read();
		} catch {
			return otherwise;
		}
	};
	const list = (dir) => attempt(() => readdirSync(join(root, dir)).map((file) => join(root, dir, file)), []);
	return list("todos/forge").some((file) => file.endsWith(".md"))
		|| list("todos/done").some((file) => /\/forge-[^/]*\.md$/.test(file) && attempt(() => statSync(file).ctimeMs > since, false));
}
