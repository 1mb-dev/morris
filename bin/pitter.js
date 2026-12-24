#!/usr/bin/env node
import { stateDirs, findPi, findProject } from "../lib/box.js";
import { checkBox } from "../lib/check.js";

const USAGE = `Usage: pitter check   plant test files and prove the box keeps them out`;

async function main([command]) {
	if (command !== "check") {
		console.error(USAGE);
		return 2;
	}
	const state = stateDirs();
	const box = { state, project: findProject(process.cwd(), state), pi: findPi() };
	const problems = await checkBox(box);
	for (const problem of problems) console.error(`FAIL ${problem}`);
	if (problems.length) return 1;
	console.log(`box held: Pi ${box.pi.version}, project ${box.project}`);
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`pitter: ${error.message}`);
	process.exitCode = 1;
}
