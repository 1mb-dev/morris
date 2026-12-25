#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, join } from "node:path";
import { findCheck } from "../agent/find-check.js";
import { boxed, boxEnv, findPi, findProject, git, npmWorks, profile, stateDirs } from "../lib/box.js";
import { BUDGET, capture, measure } from "../lib/budget.js";
import { checkBox } from "../lib/check.js";
import { checkPlaybook, findPlaybook } from "../lib/playbook.js";
import { ownSettings, writeSetup, writeShared } from "../lib/setup.js";

const USAGE = `Usage: morris                  check the box and the playbook, then talk
       morris -c               go on with the last session here
       morris --print "job"    one job, no questions: the answer on stdout, the verdict on stderr
       morris check            only check: plant test files, prove the box keeps them out,
                               prove Pi loads the playbook and its push gate
       morris budget           count the tokens sent before your first message

Other arguments go to Pi. To choose the project's check: git config morris.check '<command>'`;

const STDIN_MS = 5_000;

// Pi's own flags that undo what morris has just checked.
const OFF = {
	"turns off the project's check and the push gate": ["--no-extensions", "-ne"],
	"turns off the playbook's commands": ["--no-skills", "-ns"],
	"turns off the playbook's rules": ["--no-context-files", "-nc"],
	"loads the project's own Pi settings and extensions, which can turn off the check": ["--approve", "-a"],
	"leaves morris's own Pi folder, and the check and the push gate with it": ["--agent-dir"],
};

// Past a "--" too: Pi lets a flag take "--" as its value and reads on.
function refuse(args) {
	for (const [effect, names] of Object.entries(OFF)) {
		const flag = names.find((name) => args.includes(name));
		if (flag) throw new Error(`${flag} ${effect}: leave it out`);
	}
}

const has = (args, ...flags) => flags.some((flag) => args.includes(flag));
// Pi's own commands, which start no agent.
const isCommand = (args) => ["install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"].includes(args[0]) || has(args, "--list-models", "--export");
const isRpc = (args) => args.includes("--mode") && args[args.indexOf("--mode") + 1] === "rpc";
// Pi ends a talk with a resume line of its own, which starts it without the box.
const talks = (args) => process.stdin.isTTY && process.stdout.isTTY && !isCommand(args) && !has(args, "--print", "-p", "--mode", "--no-session");
const quoted = (path) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
const command = () => (basename(process.argv[1]) === "morris" ? "morris" : `node ${quoted(process.argv[1])}`);

async function check(box, playbook) {
	const problems = (await Promise.all([checkBox(box), checkPlaybook(box, playbook)])).flat();
	for (const problem of problems) console.error(`FAIL ${problem}`);
	return problems.length === 0;
}

function start(box, args) {
	// Without it Pi trusts a project that has no Pi settings yet, and /reload would load what the agent
	// wrote since. First, where no other flag can take it for a value.
	const all = isCommand(args) ? args : ["--no-approve", ...args];
	const [program, rest] = boxed(profile(box), [process.execPath, box.pi.cli, ...all]);
	const piped = !process.stdin.isTTY && !isCommand(args) && !isRpc(args);
	const child = spawn(program, rest, { cwd: box.cwd ?? process.cwd(), env: boxEnv(box), stdio: [piped ? "pipe" : "inherit", "inherit", "inherit"] });
	const fed = !piped || feed(child);
	const talk = talks(args); // asked now: once the terminal has gone, opening it would never return
	let ended = false;
	// The terminal sends Ctrl+C to both; Pi decides what it means.
	process.on("SIGINT", () => {});
	for (const signal of ["SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			ended = true;
			child.kill(signal);
		});
	}
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", async (code, signal) => {
			if (piped) process.stdin.destroy(); // still open, it would keep morris running
			if (talk && !ended && readdirSync(box.state.sessions).some((name) => name.endsWith(".jsonl"))) console.log(`To go on in the box: ${command()} -c`);
			resolve((await fed) ? code ?? 128 + constants.signals[signal] : 1);
		});
	});
}

// Pi waits for the end of stdin before it starts on a job. A program that calls morris may leave it
// open and never write to it. Pi has not asked the model for anything by then, so it can be stopped.
// False if the job was stopped.
function feed(child) {
	return new Promise((resolve) => {
		const wait = setTimeout(() => {
			console.error(`morris: stdin is open and nothing came in for ${STDIN_MS / 1000} seconds, so the job did not start. If it needs no input, add </dev/null`);
			child.kill();
			resolve(false);
		}, STDIN_MS);
		const go = () => {
			clearTimeout(wait);
			resolve(true);
		};
		for (const event of ["data", "end"]) process.stdin.once(event, go);
		process.stdin.once("error", (error) => {
			go();
			console.error(`morris: stdin could not be read: ${error.message}`);
			child.stdin.end();
		});
		child.stdin.on("error", () => {}); // Pi may end before it has read everything
		child.on("close", go);
		process.stdin.pipe(child.stdin);
	});
}

// Empty if the provider can be used.
function signIn(box, provider) {
	const [program, all] = boxed(profile(box), [process.execPath, box.pi.cli, "auth", "check", "--provider", provider]);
	const { status, stdout, stderr } = spawnSync(program, all, { cwd: box.state.tmp, env: boxEnv(box), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
	if (status === 0) return "";
	if (status !== 1) return `the sign-in to ${provider} could not be checked, look at ${join(box.state.agent, "models.json")}: ${(stderr || stdout).trim().split("\n")[0]}`;
	return `not signed in to ${provider}. You need an API key of your own: ${command()} auth login ${provider} --api-key`;
}

// No agent runs, and no project is open.
async function auth(state, args) {
	const own = stateDirs(state.root, "auth");
	const box = { state: own, project: own.home, pi: findPi(), signIn: true, cwd: own.home };
	writeShared(own);
	const problems = await checkBox(box);
	for (const problem of problems) console.error(`FAIL ${problem}`);
	return problems.length ? 1 : start(box, args);
}

async function budget(box, playbook) {
	const { parts, total } = measure(await capture(box, playbook), readFileSync(join(box.state.agent, "AGENTS.md"), "utf8"));
	for (const [name, size] of Object.entries(parts)) console.log(`${String(size).padStart(6)}  ${name}`);
	console.log(`${String(total).padStart(6)}  total of ${BUDGET}, estimated at four characters a token`);
	console.log("        not counted: a project's own AGENTS.md or CLAUDE.md, which Pi adds");
	if (total <= BUDGET) return 0;
	console.error(`FAIL over the budget by ${total - BUDGET}`);
	return 1;
}

async function main(args) {
	if (["help", "-h", "--help"].includes(args[0])) {
		console.log(USAGE);
		return 0;
	}
	if (["--version", "-v"].includes(args[0])) {
		console.log(`morris ${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}, Pi ${findPi().version}`);
		return 0;
	}
	refuse(args);
	const state = stateDirs();
	if (args[0] === "auth") return auth(state, args);
	// All that is missing is told at once, so that a first start is not a string of refusals.
	const missing = [];
	const attempt = (find) => {
		try {
			return find();
		} catch (error) {
			missing.push(error.message);
		}
	};
	const pi = attempt(() => findPi());
	const playbook = attempt(() => findPlaybook());
	const project = attempt(() => findProject(process.cwd(), state, [...(playbook?.trusted ?? []), ...(pi ? [pi.modules] : [])]));
	const box = { state: stateDirs(state.root, project), project, pi, readFiles: playbook?.readFiles };
	const settings = attempt(() => ownSettings(state));
	if (missing.length) {
		writeShared(state);
		// Pi runs in a box that was tried first, here too.
		if (pi && project && settings) missing.push(await checkBox(box).then((problems) => (problems.length ? "" : signIn(box, settings.defaultProvider)), (error) => error.message));
		for (const problem of missing.filter(Boolean)) console.error(`morris: ${problem}`);
		return 1;
	}
	const provider = settings.defaultProvider;
	writeSetup(state, playbook);
	if (args[0] === "budget") return budget(box, playbook);
	const found = findCheck(project, git(project, "config", "--local", "--no-includes", "morris.check"));
	if (/\bnp[mx]\b/.test(found?.command) && !npmWorks(box)) {
		throw new Error(`the project's check is \`${found.command}\`, and the box cannot read the npm that came with ${process.execPath}. Start morris with a Node from Homebrew: brew install node`);
	}
	if (!(await check(box, playbook))) return 1;
	// Another provider, model or key can be named for one start; Pi then says what is missing.
	const missingKey = !isCommand(args) && !has(args, "--provider", "--model", "--api-key") && signIn(box, provider);
	if (args[0] !== "check") {
		if (missingKey) throw new Error(missingKey);
		return start(box, args);
	}
	console.log(`box held: Pi ${pi.version}, project ${box.project}`);
	console.log(`playbook loaded: ${playbook.skills.length} skills, push gate on, from ${playbook.root}`);
	console.log(found ? `check: \`${found.command}\`` : "check: none found, so nothing backs up \"done\". Set one: git config morris.check '<command>'");
	console.log(missingKey || `signed in to ${provider}`);
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`morris: ${error.message}`);
	process.exitCode = 1;
}
