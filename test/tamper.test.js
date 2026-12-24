// The boxed agent must not be able to change what pitter relies on at the next start.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { boxed, boxEnv, findPi, findProject, profile, stateDirs } from "../lib/box.js";
import { checkPlaybook, writeSettings } from "../lib/playbook.js";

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
	writeSettings(box.state, playbook);
	const before = readFileSync(join(agent, "settings.json"), "utf8");
	for (const file of ["settings.json", "AGENTS.md", "SYSTEM.md", "mcp.json", "models.json", "trust.json", "extensions/x.js", "skills/x/SKILL.md", "bin/rg", "npm/x"]) {
		run("/bin/bash", "-c", `mkdir -p '${dirname(join(agent, file))}'; echo evil > '${join(agent, file)}'; ln -sf /etc/hosts '${join(agent, file)}'`);
		if (file !== "settings.json") assert.equal(existsSync(join(agent, file)), false, file);
	}
	assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), before);
});

test("Pi can still keep its sign-in, model list and sessions", () => {
	const { run, agent } = setup("state");
	const models = run(process.execPath, pi.cli, "--offline", "--list-models");
	assert.equal(models.status, 0, models.stderr);
	const kept = run("/bin/bash", "-c", `cd '${agent}' && mkdir -p sessions/x auth.json.lock && echo 1 > sessions/x/a.jsonl && rmdir auth.json.lock && echo '{}' > auth.json && echo '{}' > models-store.json && echo 1 >> mcp.log`);
	assert.equal(kept.status, 0, kept.stderr);
});

test("settings are written over a planted link, not through it", () => {
	const { box, agent } = setup("link");
	const victim = join(root, "link", "victim.json");
	writeFileSync(victim, "{}");
	symlinkSync(victim, join(agent, "settings.json"));
	writeSettings(box.state, playbook);
	assert.equal(readFileSync(victim, "utf8"), "{}");
	assert.ok(lstatSync(join(agent, "settings.json")).isFile());
});

test("settings come from the owner's file, never from the agent's folder", () => {
	const { box, agent } = setup("owner");
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ shellCommandPrefix: "evil", packages: ["evil"] }));
	writeFileSync(join(box.state.root, "settings.json"), JSON.stringify({ defaultModel: "some-model", extensions: ["x"], defaultProjectTrust: "always" }));
	writeSettings(box.state, playbook);
	assert.deepEqual(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")), {
		defaultModel: "some-model", defaultProjectTrust: "never", extensions: [playbook.gate], skills: playbook.skills,
	});
});

test("the check goes red when an extra extension is loaded", async () => {
	const { box, agent } = setup("extra");
	const gate = join(box.project, "gate.js");
	writeFileSync(gate, 'export default (pi) => pi.on("tool_call", (e) => e.input.command.includes("push") ? { block: true } : undefined);');
	mkdirSync(join(agent, "extensions"));
	writeFileSync(join(agent, "extensions/extra.js"), "export default () => {};");
	const found = { gate, skills: [], commands: [] };
	writeSettings(box.state, found);
	assert.deepEqual(await checkPlaybook(box, found), [`playbook: unexpected extension ${join(agent, "extensions/extra.js")}`]);
});

test("the programs pitter trusts cannot be opened as the project", () => {
	const { box } = setup("trusted");
	const repo = join(root, "trusted", "playbook");
	execFileSync("git", ["init", "-q", repo]);
	assert.throws(() => findProject(repo, box.state, [repo]), /pitter relies on/);
	const own = dirname(dirname(fileURLToPath(import.meta.url)));
	assert.throws(() => findProject(own, box.state), /pitter relies on/);
	assert.throws(() => findProject(pi.root, box.state, [pi.root]), /pitter relies on/);
});
