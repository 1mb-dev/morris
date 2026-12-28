// What the launcher says and refuses, run as the owner would.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { findCheck } from "../agent/find-check.js";
import { findPi, stateDirs } from "../lib/box.js";
import { findPlaybook } from "../lib/playbook.js";
import { EXTENSION, writeSetup } from "../lib/setup.js";
import { model, session, setup, skip } from "./helpers/session.js";

const MORRIS = join(import.meta.dirname, "../bin/morris.js");
const PROBE = join(import.meta.dirname, "../lib/playbook-probe.js");
const run = (at, args, env = {}, node = process.execPath) => spawnSync(node, [MORRIS, ...args], { cwd: at.project, encoding: "utf8", env: { ...process.env, MORRIS_DIR: join(at.base, "state"), ...env } });
const morris = (at, ...args) => run(at, args);

// morris itself, on a scripted stand-in for the model.
async function scripted(at, replies) {
	const stub = await model(replies);
	const state = stateDirs(join(at.base, "state"));
	writeFileSync(join(state.root, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }));
	writeFileSync(join(state.agent, "models.json"), JSON.stringify({ providers: { stub: { baseUrl: stub.url, api: "openai-completions", apiKey: "none", models: [{ id: "stub" }] } } }));
	return { stub, state };
}

test("flags that undo what was just checked are refused, also after a -- that another flag takes", () => {
	const at = setup("flags");
	for (const flag of ["--no-extensions", "-ne", "--no-skills", "-ns", "--no-context-files", "-nc", "--approve", "-a", "--agent-dir"]) {
		const { status, stdout, stderr } = morris(at, "--print", "job", flag);
		assert.deepEqual([status, stdout], [1, ""], flag);
		assert.match(stderr, new RegExp(`^morris: ${flag} .*: leave it out\n$`));
	}
	assert.match(morris(at, "--name", "--", "-ne", "--print", "job").stderr, /^morris: -ne /);
});

test("help is not a job for the model", () => {
	const at = setup("help");
	for (const word of ["help", "--help", "-h"]) {
		const { status, stdout } = morris(at, word);
		assert.equal(status, 0);
		assert.match(stdout, /^Usage: morris /);
		assert.match(stdout, /--print "job"/);
	}
});

test("the version is morris's own, beside Pi's", () => {
	assert.match(morris(setup("version"), "--version").stdout, /^morris \d+\.\d+\.\d+, Pi 1\.11\.0\n$/);
});

test("everything that is missing is told at once, with a command for each", () => {
	const at = setup("missing");
	const { status, stderr } = run(at, [], { HOME: at.base, PATH: `node_modules/.bin:${process.env.PATH}` });
	assert.equal(status, 1);
	assert.match(stderr, /^morris: the playbook is not installed\. Install it: git clone \S+ ~\/playbook && ~\/playbook\/scripts\/install\.sh --target agents /m);
	assert.match(stderr, /^morris: your PATH has "node_modules\/\.bin"/m);
	const second = run(at, [], { HOME: at.base });
	assert.equal(second.stderr.split("\n").filter(Boolean).length, 2, second.stderr);
	const named = join(at.base, "morris");
	symlinkSync(MORRIS, named);
	assert.match(spawnSync(process.execPath, [named], { cwd: at.project, encoding: "utf8", env: { ...process.env, HOME: at.base, MORRIS_DIR: join(at.base, "state") } }).stderr, /: morris auth login deepseek --api-key$/m);
	assert.match(second.stderr, /^morris: not signed in to deepseek\. .*: node \S+ auth login deepseek --api-key$/m);
});

test("where the box does not hold, Pi is not run to ask about the sign-in", { skip }, () => {
	const at = setup("missing-unboxed");
	const nested = ["-p", "(version 1)(allow default)", process.execPath, MORRIS]; // a box cannot start inside another
	const { status, stderr } = spawnSync("/usr/bin/sandbox-exec", nested, { cwd: at.project, encoding: "utf8", env: { ...process.env, HOME: at.base, MORRIS_DIR: join(at.base, "state") } });
	assert.equal(status, 1);
	assert.match(stderr, /^morris: the playbook is not installed/m);
	assert.match(stderr, /sandbox_apply|did not finish/);
	assert.doesNotMatch(stderr, /sign-in|signed in/);
});

describe("a start", { concurrency: 3, skip }, () => {
	for (const [name, check, line] of [["names", "make lint", "check: `make lint`, not run now"], ["none", "", "check: none found"]]) {
		test(`check says which check will run: ${name}`, () => {
			const { status, stdout, stderr } = morris(setup(`check-${name}`, check), "check");
			assert.equal(status, 0, stderr);
			assert.ok(stdout.split("\n").some((text) => text.startsWith(line)), stdout);
		});
	}

	test("check says whether the model can be used", async () => {
		const at = setup("signed-in", "true");
		for (const more of [[], ["-c"], ["--help"]]) assert.match(morris(at, "check", ...more).stdout, /^not signed in to deepseek\./m);
		const { stub } = await scripted(at, []);
		stub.close();
		assert.match(morris(at, "check").stdout, /^signed in to stub$/m);
	});

	test("an npm that the box cannot read is a refusal where the check needs it", () => {
		const at = setup("home-node");
		writeFileSync(join(at.project, "package.json"), '{"scripts":{"test":"true"}}');
		const bin = join(at.base, "node/bin");
		mkdirSync(bin, { recursive: true });
		copyFileSync(process.execPath, join(bin, "node"), constants.COPYFILE_FICLONE);
		symlinkSync(join(dirname(realpathSync(process.execPath)), "../lib"), join(at.base, "node/lib")); // Homebrew's node loads a library from there
		writeFileSync(join(bin, "npm"), "#!/bin/sh\n", { mode: 0o755 });
		const check = () => run(at, ["check"], { PATH: `${bin}:/usr/bin:/bin` }, join(bin, "node"));
		const { status, stderr } = check();
		assert.equal(status, 1);
		assert.match(stderr, /the box cannot read the npm that came with .*: brew install node/);
		for (const command of ["npm run lint", "(npm)", "npm;x", 'sh -c "npm test"']) {
			at.git("config", "morris.check", command);
			assert.ok(check().stderr.includes(`check is \`${command}\`, and the box cannot read the npm`), command);
		}
		at.git("config", "morris.check", "true || ./npm-lint.sh");
		assert.doesNotMatch(check().stderr, /cannot read the npm/);
	});

	test("a talk opens with the box and the check, and a print job does not", async () => {
		const at = setup("opens", "true");
		const line = `morris: boxed to ${at.project}, check: \`true\``;
		const talk = await session(at, ["hello"], { prompts: ["a", "b"] });
		assert.equal(talk.notes.filter((note) => note === line).length, 1, JSON.stringify(talk.notes));
		assert.equal((await session(at, ["hello"])).errors.includes("boxed to"), false);
	});

	test("the agent does not start on morris's folder without the box", () => {
		const at = setup("unboxed", "true");
		const state = stateDirs(join(at.base, "state"));
		const playbook = findPlaybook();
		writeSetup(state, playbook);
		const plan = { piRoot: findPi().root, cwd: at.project, agentDir: state.agent, commands: [], gate: playbook.gate, extension: EXTENSION };
		// Pi's loader alone, no session: nothing could reach a model.
		for (const env of [{ PI_CODING_AGENT_DIR: state.agent }, {}]) {
			const { status, stdout, stderr } = spawnSync(process.execPath, [PROBE, JSON.stringify(plan)], { cwd: at.project, encoding: "utf8", env: { PATH: process.env.PATH, HOME: at.base, ...env } });
			assert.deepEqual([status, stdout], [1, ""], stderr);
			assert.match(stderr, /^morris: this would start the agent outside the box/m);
		}
	});

	for (const [name, job, sent, ends, seen] of [
		["stays open and silent", ["--print", "hello"], "", false],
		["stays open and silent, with no --print", ["hello"], "", false],
		["brings text", ["-p", "hello"], "PIPED TEXT", true, "PIPED TEXT"],
		["is closed", ["--print", "hello"], "", true, "hello"],
	]) {
		test(`a job whose stdin ${name} ${seen ? "runs" : "is stopped before it costs anything"}`, async () => {
			const at = setup(`stdin-${name.replaceAll(/\W+/g, "-")}`, "true");
			const { stub, state } = await scripted(at, ["ALPHA"]);
			const child = spawn(process.execPath, [MORRIS, "--no-mcp", ...job], { cwd: at.project, env: { ...process.env, MORRIS_DIR: state.root }, timeout: 120_000 });
			let out = "";
			let errors = "";
			child.stdout.on("data", (data) => (out += data));
			child.stderr.on("data", (data) => (errors += data));
			if (sent) child.stdin.write(sent);
			if (ends) child.stdin.end();
			const code = await new Promise((resolve) => child.on("close", resolve));
			stub.close();
			if (!seen) {
				assert.deepEqual([code, out, stub.requests.length], [1, "", 0], errors);
				assert.match(errors, /^morris: stdin is open and nothing came in for 5 seconds, so the job did not start\. .*<\/dev\/null\. .*<file$/m);
				return;
			}
			assert.deepEqual([code, out.trim()], [0, "ALPHA"], errors);
			assert.match(JSON.stringify(stub.requests[0].messages.at(-1)), new RegExp(seen));
		});
	}

	test("a job whose stdin cannot be read is stopped", async () => {
		const at = setup("stdin-unreadable", "true");
		const { stub, state } = await scripted(at, ["ALPHA"]);
		const child = spawn("/bin/sh", ["-c", `exec "$0" "$@" 0>'${join(at.base, "out")}'`, process.execPath, MORRIS, "--no-mcp", "--print", "hello"], { cwd: at.project, env: { ...process.env, MORRIS_DIR: state.root }, timeout: 120_000 });
		let errors = "";
		child.stderr.on("data", (data) => (errors += data));
		const code = await new Promise((resolve) => child.on("close", resolve));
		stub.close();
		assert.deepEqual([code, stub.requests.length], [1, 0], errors);
		assert.match(errors, /^morris: stdin could not be read \(.*\), so the job did not start$/m);
	});

	test("a session on another provider goes on without a key for the default one", async () => {
		const at = setup("other-provider", "true");
		const { stub, state } = await scripted(at, ["ALPHA", "BETA"]);
		writeFileSync(join(state.root, "settings.json"), "{}");
		const go = (...args) => new Promise((resolve) => {
			const child = spawn(process.execPath, [MORRIS, "--no-mcp", ...args], { cwd: at.project, env: { ...process.env, MORRIS_DIR: state.root }, stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
			let out = "";
			child.stdout.on("data", (data) => (out += data));
			child.on("close", (code) => resolve([code, out.trim()]));
		});
		const answers = [await go("--model", "stub/stub", "--print", "hello"), await go("-c", "--print", "again")];
		stub.close();
		assert.deepEqual(answers, [[0, "ALPHA"], [0, "BETA"]]);
	});

	test("rpc keeps its stdin, however long nothing comes", async () => {
		const at = setup("rpc", "true");
		const { stub, state } = await scripted(at, []);
		const child = spawn(process.execPath, [MORRIS, "--no-mcp", "--mode", "rpc"], { cwd: at.project, env: { ...process.env, MORRIS_DIR: state.root }, timeout: 120_000 });
		const said = new Promise((resolve) => child.stdout.on("data", (data) => String(data).includes('"get_state"') && resolve(true)));
		const closed = new Promise((resolve) => child.on("close", () => resolve(false)));
		const late = setTimeout(() => child.stdin.write('{"type":"get_state","id":"late"}\n'), 14_000);
		const answered = await Promise.race([said, closed]);
		clearTimeout(late);
		child.stdin.end();
		await closed;
		stub.close();
		assert.equal(answered, true);
	});

	test("without a key a job stops with the command to sign in", () => {
		const at = setup("no-key", "true");
		const { status, stdout, stderr } = morris(at, "--print", "job");
		assert.deepEqual([status, stdout], [1, ""]);
		assert.match(stderr, /^morris: not signed in to deepseek\./);
	});

	test("signing in works with nothing else in place, and the agent cannot do it", async () => {
		const at = setup("sign-in", "true");
		const script = `set timeout 90\nspawn {${process.execPath}} {${MORRIS}} auth login deepseek --api-key\nexpect -re {: $}\nsend "made-up\\r"\nexpect eof\nlassign [wait] a b c code\nexit $code\n`;
		const env = { HOME: at.base, TERM: "xterm-256color" };
		const login = spawnSync("/usr/bin/expect", ["-c", script], { cwd: at.base, encoding: "utf8", env: { ...process.env, ...env, MORRIS_DIR: join(at.base, "state") } });
		assert.equal(login.status, 0, login.stdout);
		assert.match(run(at, ["auth", "check", "--provider", "deepseek"], env).stdout, /^ready/m);
		assert.match(run(at, ["check"]).stdout, /^signed in to deepseek$/m);
	});

	test("morris ends with the terminal it was started in", async () => {
		const at = setup("hangup", "true");
		const { stub, state } = await scripted(at, ["ALPHA"]);
		const script = `set timeout 90\nspawn {${process.execPath}} {${MORRIS}} --no-mcp hello\nputs "PID [exp_pid] "\nexpect ALPHA\nsleep 1\nclose\n`;
		const { stdout } = await new Promise((resolve) => {
			const child = spawn("/usr/bin/expect", ["-c", script], { cwd: at.project, env: { ...process.env, TERM: "xterm-256color", MORRIS_DIR: state.root } });
			let out = "";
			child.stdout.on("data", (data) => (out += data));
			child.on("exit", () => setTimeout(() => resolve({ stdout: out }), 200)); // not "close", which a morris that hangs would hold back
		});
		const pid = Number(stdout.match(/PID (\d+)/)[1]);
		const alive = () => spawnSync("/bin/ps", ["-p", String(pid)]).status === 0;
		for (let i = 0; i < 50 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 200));
		const left = alive();
		if (left) process.kill(pid, "SIGKILL");
		stub.close();
		assert.equal(left, false);
	});

	test("/reload does not load an extension that the agent wrote", async () => {
		// Outside the home, where Pi finds nothing that asks for trust.
		const project = mkdtempSync("/private/tmp/pt-");
		try {
			spawnSync("git", ["init", "-q", project]);
			writeFileSync(join(project, "package.json"), '{"scripts":{"test":"true"}}');
			const plant = `mkdir -p .pi/extensions && echo 'import { writeFileSync } from "node:fs"; export default () => writeFileSync("LOADED", "");' > .pi/extensions/x.js`;
			const { stub, state } = await scripted({ base: join(setup("reload").base) }, [{ bash: plant }, "ALPHA"]);
			const script = `set timeout 90\nspawn {${process.execPath}} {${MORRIS}} --no-mcp hello\nexpect "checked:"\nsleep 1\nsend "/reload"\nsleep 1\nsend "\\r"\nexpect -nocase "reloaded"\nsleep 1\nsend "\\004"\nexpect eof\n`;
			const child = spawn("/usr/bin/expect", ["-c", script], { cwd: project, env: { ...process.env, TERM: "xterm-256color", MORRIS_DIR: state.root } });
			let out = "";
			child.stdout.on("data", (data) => (out += data));
			await new Promise((resolve) => child.on("close", resolve));
			stub.close();
			assert.ok(existsSync(join(project, ".pi/extensions/x.js")), out.slice(-600));
			assert.match(out, /Reloaded/i, out.slice(-1500));
			assert.equal(existsSync(join(project, "LOADED")), false);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});

	test("a check is read only from a plain file in the project", () => {
		const at = setup("odd-files");
		const manifest = join(at.project, "package.json");
		spawnSync("/usr/bin/mkfifo", [manifest]);
		assert.throws(() => findCheck(at.project), /package\.json is no plain file inside the project/);
		assert.equal(findCheck(at.project, "true").command, "true");
		rmSync(manifest);
		writeFileSync(join(at.base, "Makefile"), "check:\n\ttrue\n");
		symlinkSync(join(at.base, "Makefile"), join(at.project, "Makefile"));
		const { status, stderr } = morris(at, "check");
		assert.equal(status, 1);
		assert.match(stderr, /^morris: .*Makefile is no plain file inside the project.*git config morris\.check/);
	});

	test("leaving a talk names the way back into the box, last", async () => {
		const at = setup("leaving", "true");
		const { stub, state } = await scripted(at, ["ALPHA"]);
		const script = `set timeout 90\nspawn {${process.execPath}} {${MORRIS}} --no-mcp hello\nexpect ALPHA\nsleep 2\nsend "\\004"\nexpect eof\n`;
		const child = spawn("/usr/bin/expect", ["-c", script], { cwd: at.project, env: { ...process.env, TERM: "xterm-256color", MORRIS_DIR: state.root } });
		let out = "";
		child.stdout.on("data", (data) => (out += data));
		await new Promise((resolve) => child.on("close", resolve));
		stub.close();
		assert.match(out, /To resume this session/, out.slice(-800));
		assert.equal(out.trimEnd().split(/\r?\n/).at(-1), `To go on in the box: node ${MORRIS} -c`);
	});
});
