// Builds morris's own Pi folder at every start. The box can read these files and not change them.
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_DIR = fileURLToPath(new URL("../agent", import.meta.url));
export const EXTENSION = join(AGENT_DIR, "extension.js");

const MODEL = { defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" };
// Without this a 1M-token model carries everything until about 983,600 tokens.
const COMPACT_AT = 200_000;
const compactEarly = { reserveTokens: 1_000_000 - COMPACT_AT };
const DEFAULTS = {
	...MODEL,
	quietStartup: "header", // without the names of all the skills, which push morris's own line off the screen
	compaction: { modelOverrides: { "deepseek/deepseek-v4-pro": compactEarly, "deepseek/deepseek-flash": compactEarly } },
};
// Only search is declared to the model. Codemode would cost tokens at every start.
const MCP = {
	autoEnableCodemode: false,
	mcpServers: { exa: { url: "https://mcp.exa.ai/mcp", exposure: "hidden", toolExposure: { web_search_exa: "direct" } } },
};

// The rename replaces whatever sits at the target, so a planted link is never written through.
function put(state, name, text) {
	const draft = join(state.canary, `${process.pid}-${name}`);
	writeFileSync(draft, text);
	renameSync(draft, join(state.agent, name));
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

export function ownSettings(state) {
	const file = join(state.root, "settings.json");
	if (!existsSync(file)) return DEFAULTS;
	let own;
	try {
		own = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`${file} is not valid JSON: ${error.message}`);
	}
	const compaction = { ...DEFAULTS.compaction, ...own.compaction };
	compaction.modelOverrides = { ...DEFAULTS.compaction.modelOverrides, ...own.compaction?.modelOverrides };
	return { ...DEFAULTS, ...own, compaction };
}

// Pi wants these files and the box keeps it from making them: without mcp-auth.json there is no web
// search. The model list starts empty each time, so that nothing an older morris let an agent put
// there is left.
export function writeShared(state) {
	for (const name of ["auth.json", "mcp-auth.json"]) {
		const file = join(state.agent, name);
		if (!existsSync(file)) writeFileSync(file, "{}", { mode: 0o600 });
	}
	put(state, "models-store.json", "{}\n");
}

export function writeSetup(state, playbook) {
	const own = ownSettings(state);
	const settings = { skills: playbook.skills, extensions: [playbook.gate, EXTENSION], defaultProjectTrust: "never" };
	const file = join(state.root, "settings.json");
	const theirs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	for (const key of Object.keys(settings).filter((name) => name in theirs)) console.error(`morris: ignoring "${key}" in ${file}, morris sets it`);
	writeShared(state);
	put(state, "settings.json", json({ ...own, ...settings }));
	put(state, "mcp.json", json(MCP));
	writeInstructions(state);
}

// The owner's own ~/.morris/AGENTS.md wins over the one shipped here. A file edited in place is
// neither, so it is left alone and named.
function writeInstructions(state) {
	const own = join(state.root, "AGENTS.md");
	const wanted = existsSync(own) ? own : join(AGENT_DIR, "AGENTS.md");
	const installed = join(state.agent, "AGENTS.md");
	const record = join(state.root, ".agents-md-installed");
	if (existsSync(installed)) {
		const now = readFileSync(installed, "utf8");
		const known = [wanted, record].some((file) => existsSync(file) && readFileSync(file, "utf8") === now);
		if (!known) throw new Error(`${installed} was not written by morris. Compare: diff '${wanted}' '${installed}'. To keep yours, move it to ${own}`);
	}
	put(state, "AGENTS.md", readFileSync(wanted, "utf8"));
	copyFileSync(wanted, record);
}
