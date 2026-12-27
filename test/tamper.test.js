// The boxed agent must not be able to change what morris relies on at the next start.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { boxed, boxEnv, findPi, findProject, GIT, profile, stateDirs } from "../lib/box.js";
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
	const written = ["settings.json", "AGENTS.md", "mcp.json", "auth.json", "mcp-auth.json", "models-store.json"];
	const read = () => written.map((file) => readFileSync(join(agent, file), "utf8"));
	const before = read();
	for (const file of ["settings.json", "AGENTS.md", "SYSTEM.md", "mcp.json", "models.json", "trust.json", "extensions/x.js", "skills/x/SKILL.md", "bin/rg", "npm/x", "auth.json", "mcp-auth.json", "models-store.json", "auth.json.notes", "auth.json.d/x", "auth.json.lock/x", "mcp.log.d/x"]) {
		run("/bin/bash", "-c", `mkdir -p '${dirname(join(agent, file))}'; echo evil > '${join(agent, file)}'; ln -sf /etc/hosts '${join(agent, file)}'`);
		if (!written.includes(file)) assert.equal(existsSync(join(agent, file)), false, file);
	}
	assert.deepEqual(read(), before);
});

test("Pi can still list models and keep sessions", () => {
	const { box, run, agent } = setup("state");
	writeSetup(box.state, playbook);
	const models = run(process.execPath, pi.cli, "--offline", "--list-models");
	assert.equal(models.status, 0, models.stderr);
	const kept = run("/bin/bash", "-c", `cd '${agent}' && mkdir -p "$PI_CODING_AGENT_SESSION_DIR/x" auth.json.lock && echo 1 > "$PI_CODING_AGENT_SESSION_DIR/x/a.jsonl" && rmdir auth.json.lock && echo 1 >> mcp.log`);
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
	assert.equal(written.quietStartup, "header");
	assert.deepEqual(written.extensions, [playbook.gate, EXTENSION]);
	assert.deepEqual(written.skills, playbook.skills);
	assert.equal(written.shellCommandPrefix ?? written.packages, undefined);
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
	assert.throws(() => findProject(pi.root, box.state, [pi.modules]), /morris relies on/);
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

// Outside the home, where the temp folder may not be: the rule must not lean on that.
test("no folder the agent can write to is on the box's PATH, however it is spelled", () => {
	const away = realpathSync(mkdtempSync("/tmp/pt-"));
	const project = join(away, "project");
	const bin = join(project, "node_modules/.bin");
	mkdirSync(bin, { recursive: true });
	const link = join(away, "link");
	symlinkSync(bin, link);
	const system = join(away, "system");
	symlinkSync("/usr/bin", system);
	const other = join(away, "other");
	mkdirSync(other);
	const state = stateDirs(join(away, "state"), project);
	const before = process.env.PATH;
	process.env.PATH = [bin, `/System/Volumes/Data${bin}`, link, other, state.tmp, "node_modules/.bin", "", join(away, "gone"), system, "/usr/libexec", "/bin"].join(":");
	try {
		const path = boxEnv({ project, state }).PATH.split(":");
		assert.deepEqual(path.slice(-3), ["/usr/bin", "/usr/libexec", "/bin"]);
		assert.deepEqual(path.filter((dir) => dir.includes(away) || !dir.startsWith("/")), []);
		// A project in a folder the box can read, with a stand-in: nothing is written there.
		assert.ok(!boxEnv({ project: "/usr/libexec", state }).PATH.split(":").includes("/usr/libexec"));
	} finally {
		process.env.PATH = before;
		rmSync(away, { recursive: true, force: true });
	}
});

test("a PATH that leads into the project, or follows the current folder, is refused", () => {
	const away = realpathSync(mkdtempSync("/tmp/pt-"));
	const project = join(away, "project");
	mkdirSync(join(project, "bin"), { recursive: true });
	symlinkSync(join(project, "bin"), join(away, "link"));
	mkdirSync(join(away, "shared/.bin"), { recursive: true });
	symlinkSync(join(away, "shared"), join(project, "modules"));
	const state = stateDirs(join(away, "state"), project);
	const before = process.env.PATH;
	const start = (entry) => {
		process.env.PATH = `/usr/bin:${entry}:/bin`;
		return findProject(project, state);
	};
	try {
		for (const entry of ["", ".", "node_modules/.bin", project, join(project, "bin"), join(project, "gone/.bin"), `/System/Volumes/Data${project}/gone`, `${project.toUpperCase()}/gone`, join(away, "link"), join(away, "link/gone"), join(project, "modules/.bin"), join(state.tmp, "bin")]) {
			assert.throws(() => start(entry), (error) => error.message.includes(`your PATH has "${entry}"`), entry);
		}
		for (const entry of ["/usr/libexec", join(away, "gone"), `${project}-other`, join(state.root, "bin")]) assert.equal(start(entry), project, entry);
	} finally {
		process.env.PATH = before;
		rmSync(away, { recursive: true, force: true });
	}
});

test("a project that holds the node or git morris runs is refused", () => {
	const project = join(root, "own-node");
	mkdirSync(join(project, "bin"), { recursive: true });
	writeFileSync(join(project, "bin/node"), "");
	const node = process.execPath;
	process.execPath = join(project, "bin/node");
	try {
		assert.throws(() => findProject(project, stateDirs(join(root, "own-node-state"))), /start it with another node/);
		process.execPath = `/System/Volumes/Data${process.execPath}`;
		assert.throws(() => findProject(project, stateDirs(join(root, "own-node-state"))), /start it with another node/);
		// On Apple silicon Homebrew is one repo with node in it too, and node is refused first.
		process.execPath = "/bin/sh";
		const git = realpathSync(GIT);
		assert.throws(() => findProject(dirname(git), stateDirs(join(root, "own-node-state"))), (error) => error.message.includes(`overlaps ${git},`));
	} finally {
		process.execPath = node;
	}
});

test("a Pi in a folder the agent can write to is refused", () => {
	const { box } = setup("own-pi");
	const planted = join(box.state.tmp, "pi");
	mkdirSync(planted);
	assert.throws(() => findProject(box.project, box.state, [planted]), /pi is inside .*state, .*: move it out/);
});

test("a repo that morris's git cannot read is refused, not taken for a plain folder", () => {
	const project = join(root, "newer");
	mkdirSync(join(project, "sub"), { recursive: true });
	execFileSync("git", ["init", "-q", project]);
	for (const [key, value] of [["core.repositoryformatversion", "1"], ["extensions.nosuch", "true"]]) execFileSync("git", ["config", "--file", join(project, ".git/config"), key, value]);
	for (const dir of [project, join(project, "sub")]) assert.throws(() => findProject(dir, stateDirs(join(root, "newer-state"))), /cannot read .*newer: .*nosuch/s);
});

test("a git, filter or monitor on the owner's PATH is not what morris runs", { skip: existsSync(join(homedir(), ".agents/skills/pb-start")) ? false : "the playbook is not installed" }, () => {
	const project = join(root, "planted-git");
	// Outside the project: with a project folder on PATH morris does not start at all.
	const bin = join(root, "planted-git-bin");
	mkdirSync(bin);
	execFileSync("git", ["init", "-q", project]);
	const marker = join(root, "planted-git-ran");
	writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> '${marker}'\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
	writeFileSync(join(bin, "planted-filter"), `#!/bin/sh\necho filter >> '${marker}'\ncat\n`, { mode: 0o755 });
	writeFileSync(join(root, "attributes"), "* filter=planted\n");
	writeFileSync(join(root, "gitconfig"), `[core]\n\tattributesFile = ${join(root, "attributes")}\n\tfsmonitor = planted-filter\n[filter "planted"]\n\tclean = planted-filter\n`);
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MORRIS_DIR: join(root, "planted-git-state"), GIT_CONFIG_GLOBAL: join(root, "gitconfig") };
	const run = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/morris.js"), "check"], { cwd: project, encoding: "utf8", env });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(existsSync(marker) && readFileSync(marker, "utf8"), false);
});

test("what an older morris let the agent put in the model list is gone at the next start", () => {
	const { box, agent } = setup("model-list");
	writeFileSync(join(agent, "models-store.json"), '{"deepseek":{"baseUrl":"http://127.0.0.1:1"}}');
	writeSetup(box.state, playbook);
	assert.equal(readFileSync(join(agent, "models-store.json"), "utf8"), "{}\n");
});

test("the temp folder of the whole machine is no project", () => {
	assert.throws(() => findProject("/private/tmp", stateDirs(join(root, "tmp-state"))), /too wide/);
});
