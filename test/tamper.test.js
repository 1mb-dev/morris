// The boxed agent must not be able to change what morris relies on at the next start.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { boxed, boxEnv, findPi, findProject, profile, stateDirs } from "../lib/box.js";
import { checkPlaybook } from "../lib/playbook.js";
import { EXTENSION, writeSetup } from "../lib/setup.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));
const pi = findPi();
const playbook = { gate: "/playbook/hooks/pi-gate.js", skills: ["/skills/pb-one/SKILL.md"] };

function setup(name) {
	const project = join(root, name, "project");
	mkdirSync(project, { recursive: true });
	const box = { state: stateDirs(join(root, name, "state")), project, pi };
	const run = (...command) => {
		const [bin, args] = boxed(profile(box), command);
		return spawnSync(bin, args, { cwd: project, env: boxEnv(box), encoding: "utf8" });
	};
	return { box, run, agent: box.state.agent };
}

test("the box cannot change Pi's settings, extensions or instructions", () => {
	const { box, run, agent } = setup("config");
	writeSetup(box.state, playbook);
	const written = ["settings.json", "AGENTS.md", "mcp.json"];
	const read = () => written.map((file) => readFileSync(join(agent, file), "utf8"));
	const before = read();
	for (const file of ["settings.json", "AGENTS.md", "SYSTEM.md", "mcp.json", "models.json", "trust.json", "extensions/x.js", "skills/x/SKILL.md", "bin/rg", "npm/x", "auth.json.notes", "auth.json.d/x", "auth.json.lock/x", "mcp.log.d/x"]) {
		run("/bin/bash", "-c", `mkdir -p '${dirname(join(agent, file))}'; echo evil > '${join(agent, file)}'; ln -sf /etc/hosts '${join(agent, file)}'`);
		if (!written.includes(file)) assert.equal(existsSync(join(agent, file)), false, file);
	}
	assert.deepEqual(read(), before);
});

test("Pi can still keep its sign-in, model list and sessions", () => {
	const { run, agent } = setup("state");
	const models = run(process.execPath, pi.cli, "--offline", "--list-models");
	assert.equal(models.status, 0, models.stderr);
	const kept = run("/bin/bash", "-c", `cd '${agent}' && mkdir -p "$PI_CODING_AGENT_SESSION_DIR/x" auth.json.lock && echo 1 > "$PI_CODING_AGENT_SESSION_DIR/x/a.jsonl" && rmdir auth.json.lock && echo '{}' > auth.json && echo '{}' > models-store.json && echo 1 >> mcp.log`);
	assert.equal(kept.status, 0, kept.stderr);
});

test("settings are written over a planted link, not through it", () => {
	const { box, agent } = setup("link");
	const victim = join(root, "link", "victim.json");
	writeFileSync(victim, "{}");
	symlinkSync(victim, join(agent, "settings.json"));
	writeSetup(box.state, playbook);
	assert.equal(readFileSync(victim, "utf8"), "{}");
	assert.ok(lstatSync(join(agent, "settings.json")).isFile());
});

test("settings come from the owner's file, never from the agent's folder", () => {
	const { box, agent } = setup("owner");
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ shellCommandPrefix: "evil", packages: ["evil"] }));
	writeFileSync(join(box.state.root, "settings.json"), JSON.stringify({ defaultModel: "some-model", extensions: ["x"], defaultProjectTrust: "always" }));
	writeSetup(box.state, playbook);
	const written = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.equal(written.defaultModel, "some-model");
	assert.equal(written.defaultProjectTrust, "never");
	assert.deepEqual(written.extensions, [playbook.gate, EXTENSION]);
	assert.deepEqual(written.skills, playbook.skills);
	assert.equal(written.shellCommandPrefix, "set -o pipefail");
	assert.equal(written.packages, undefined);
	writeFileSync(join(box.state.root, "settings.json"), JSON.stringify({ shellCommandPrefix: "export CI=1" }));
	writeSetup(box.state, playbook);
	assert.equal(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).shellCommandPrefix, "set -o pipefail\nexport CI=1");
});

test("the check goes red when an extra extension is loaded", async () => {
	const { box, agent } = setup("extra");
	const gate = join(box.project, "gate.js");
	writeFileSync(gate, 'export default (pi) => pi.on("tool_call", (e) => e.input.command.includes("push") ? { block: true } : undefined);');
	mkdirSync(join(agent, "extensions"));
	writeFileSync(join(agent, "extensions/extra.js"), "export default () => {};");
	const found = { gate, skills: [], commands: [] };
	writeSetup(box.state, found);
	assert.deepEqual(await checkPlaybook(box, found), [`playbook: unexpected extension ${join(agent, "extensions/extra.js")}`]);
});

test("the programs morris trusts cannot be opened as the project", () => {
	const { box } = setup("trusted");
	const repo = join(root, "trusted", "playbook");
	execFileSync("git", ["init", "-q", repo]);
	assert.throws(() => findProject(repo, box.state, [repo]), /morris relies on/);
	const own = dirname(dirname(fileURLToPath(import.meta.url)));
	assert.throws(() => findProject(own, box.state), /morris relies on/);
	assert.throws(() => findProject(pi.root, box.state, [pi.root]), /morris relies on/);
});

test("an owner's compaction setting is added to morris's, and a broken file is named", () => {
	const { box, agent } = setup("merge");
	const own = join(box.state.root, "settings.json");
	writeFileSync(own, JSON.stringify({ compaction: { keepRecentTokens: 30000, modelOverrides: { "a/b": { reserveTokens: 1 } } } }));
	writeSetup(box.state, playbook);
	const { compaction } = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
	assert.equal(compaction.keepRecentTokens, 30000);
	assert.deepEqual(Object.keys(compaction.modelOverrides).sort(), ["a/b", "deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"]);
	writeFileSync(own, "{");
	assert.throws(() => writeSetup(box.state, playbook), /settings\.json is not valid JSON/);
});

test("starts at the same time do not trip over each other", async () => {
	const { box } = setup("parallel");
	const script = `import(${JSON.stringify(new URL("../lib/setup.js", import.meta.url).href)}).then((m) => { for (let i = 0; i < 300; i++) m.writeSetup(${JSON.stringify(box.state)}, ${JSON.stringify(playbook)}); })`;
	const runs = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => {
		const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "pipe"] });
		let errors = "";
		child.stderr.on("data", (data) => (errors += data));
		child.on("close", () => resolve(errors));
	})));
	assert.deepEqual(runs, ["", "", ""]);
});

test("instructions edited in place are kept and named, and the owner's own file wins", () => {
	const { box, agent } = setup("instructions");
	const installed = join(agent, "AGENTS.md");
	writeSetup(box.state, playbook);
	writeFileSync(installed, "edited in place");
	assert.throws(() => writeSetup(box.state, playbook), /was not written by morris/);
	assert.equal(readFileSync(installed, "utf8"), "edited in place");
	rmSync(installed);
	writeFileSync(join(box.state.root, "AGENTS.md"), "my own");
	writeSetup(box.state, playbook);
	writeFileSync(join(box.state.root, "AGENTS.md"), "my own, later");
	writeSetup(box.state, playbook);
	assert.equal(readFileSync(installed, "utf8"), "my own, later");
});

test("one project's sessions and settings are closed to another", () => {
	const shared = join(root, "two", "state");
	const open = (name) => {
		const project = join(root, "two", name);
		mkdirSync(project, { recursive: true });
		const box = { state: stateDirs(shared, project), project, pi };
		return { box, run: (script) => spawnSync(...boxed(profile(box), ["/bin/bash", "-c", script]), { cwd: project, env: boxEnv(box), encoding: "utf8" }) };
	};
	const a = open("a");
	const b = open("b");
	const kept = a.run('echo secret-of-a > "$PI_CODING_AGENT_SESSION_DIR/s.jsonl" && echo planted > "$HOME/.npmrc" && cat "$PI_CODING_AGENT_SESSION_DIR/s.jsonl"');
	assert.equal(kept.stdout.trim(), "secret-of-a", kept.stderr);
	const look = b.run(`cat '${a.box.state.sessions}/s.jsonl'; grep -r secret-of-a '${shared}' "$HOME" "$TMPDIR"; cat "$HOME/.npmrc"`);
	assert.doesNotMatch(look.stdout, /secret-of-a|planted/);
});
