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
import { ownSettings, writeSetup } from "../lib/setup.js";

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

async function check(box, playbook) {
	const problems = (await Promise.all([checkBox(box), checkPlaybook(box, playbook)])).flat();
	for (const problem of problems) console.error(`FAIL ${problem}`);
	return problems.length === 0;
}

function start(box, args) {
	const [program, all] = boxed(profile(box), [process.execPath, box.pi.cli, ...args]);
	const piped = !process.stdin.isTTY && ["--print", "-p"].some((flag) => args.includes(flag)) && !args.includes("rpc");
	const child = spawn(program, all, { cwd: process.cwd(), env: boxEnv(box), stdio: [piped ? "pipe" : "inherit", "inherit", "inherit"] });
	if (piped) feed(child.stdin);
	// The terminal sends Ctrl+C to both; Pi decides what it means.
	process.on("SIGINT", () => {});
	for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code, signal) => {
			if (piped) process.stdin.destroy(); // still open, it would keep morris running
			if (talks(args) && readdirSync(box.state.sessions).some((name) => name.endsWith(".jsonl"))) console.log(`To go on in the box: ${command()} -c`);
			resolve(code ?? 128 + constants.signals[signal]);
		});
	});
}

// Pi waits for the end of stdin before it starts on a job. A program that calls morris may leave it
// open and never write to it.
function feed(input) {
	const wait = setTimeout(() => {
		console.error(`morris: nothing came in on stdin for ${STDIN_MS / 1000} seconds, so the job starts without it`);
		process.stdin.destroy();
		input.end();
	}, STDIN_MS);
	for (const event of ["data", "end", "error"]) process.stdin.once(event, () => clearTimeout(wait));
	input.on("error", () => {}); // Pi may end before it has read everything
	input.on("close", () => clearTimeout(wait));
	process.stdin.pipe(input);
}

// Pi ends a talk with a resume line of its own, which starts it without the box.
const talks = (args) => process.stdin.isTTY && process.stdout.isTTY && !["--print", "-p", "--mode", "--version", "-v", "--help", "-h"].some((flag) => args.includes(flag));
const quoted = (path) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
const command = () => (basename(process.argv[1]) === "morris" ? "morris" : `node ${quoted(process.argv[1])}`);

const signedIn = (box, provider) => {
	const [program, all] = boxed(profile(box), [process.execPath, box.pi.cli, "auth", "check", "--provider", provider]);
	return spawnSync(program, all, { cwd: box.project, env: boxEnv(box), stdio: "ignore", timeout: 30_000 }).status === 0;
};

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
	const provider = ownSettings(state).defaultProvider;
	const signIn = () => (signedIn(box, provider) ? "" : `not signed in to ${provider}. You need an API key of your own: ${command()} auth login ${provider} --api-key`);
	if (missing.length) {
		if (pi && project) missing.push(signIn());
		for (const problem of missing.filter(Boolean)) console.error(`morris: ${problem}`);
		return 1;
	}
	writeSetup(state, playbook);
	if (args[0] === "budget") return budget(box, playbook);
	const found = findCheck(project, git(project, "config", "--local", "--no-includes", "morris.check"));
	if (/\bnp[mx]\b/.test(found?.command) && !npmWorks(box)) {
		throw new Error(`the project's check is \`${found.command}\`, and the box cannot read the npm that came with ${process.execPath}. Start morris with a Node from Homebrew: brew install node`);
	}
	if (!(await check(box, playbook))) return 1;
	if (args[0] !== "check") return start(box, args);
	console.log(`box held: Pi ${pi.version}, project ${box.project}`);
	console.log(`playbook loaded: ${playbook.skills.length} skills, push gate on, from ${playbook.root}`);
	console.log(found ? `check: \`${found.command}\`` : "check: none found, so nothing backs up \"done\". Set one: git config morris.check '<command>'");
	console.log(signIn() || `signed in to ${provider}`);
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`morris: ${error.message}`);
	process.exitCode = 1;
}
