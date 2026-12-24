#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { boxed, boxEnv, findPi, findProject, profile, stateDirs } from "../lib/box.js";
import { BUDGET, capture, measure } from "../lib/budget.js";
import { checkBox } from "../lib/check.js";
import { checkPlaybook, findPlaybook } from "../lib/playbook.js";
import { writeSetup } from "../lib/setup.js";

const USAGE = `Usage: pitter [Pi arguments]   check the box and the playbook, then start Pi in this project
       pitter check            only check: plant test files, prove the box keeps them out,
                               prove Pi loads the playbook and its push gate
       pitter budget           count the tokens sent before your first message`;

async function check(box, playbook) {
	const problems = (await Promise.all([checkBox(box), checkPlaybook(box, playbook)])).flat();
	for (const problem of problems) console.error(`FAIL ${problem}`);
	return problems.length === 0;
}

function start(box, args) {
	const [command, all] = boxed(profile(box), [process.execPath, box.pi.cli, ...args]);
	const child = spawn(command, all, { cwd: process.cwd(), env: boxEnv(box), stdio: "inherit" });
	// The terminal sends Ctrl+C to both; Pi decides what it means.
	process.on("SIGINT", () => {});
	for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
	});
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
	if (["-h", "--help"].includes(args[0])) {
		console.log(USAGE);
		return 0;
	}
	const state = stateDirs();
	const playbook = findPlaybook();
	const pi = findPi();
	const project = findProject(process.cwd(), state, [...playbook.trusted, pi.root]);
	const box = { state: stateDirs(state.root, project), project, pi, readFiles: playbook.readFiles };
	writeSetup(state, playbook);
	if (args[0] === "budget") return budget(box, playbook);
	if (!(await check(box, playbook))) return 1;
	if (args[0] !== "check") return start(box, args);
	console.log(`box held: Pi ${pi.version}, project ${box.project}`);
	console.log(`playbook loaded: ${playbook.skills.length} skills, push gate on, from ${playbook.root}`);
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`pitter: ${error.message}`);
	process.exitCode = 1;
}
