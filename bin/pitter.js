#!/usr/bin/env node
import { stateDirs, findPi, findProject } from "../lib/box.js";
import { checkBox } from "../lib/check.js";
import { checkPlaybook, findPlaybook, writeSettings } from "../lib/playbook.js";

const USAGE = `Usage: pitter check   plant test files and prove the box keeps them out,
                      then prove Pi loads the playbook and its push gate in the box`;

async function main([command]) {
	if (command !== "check") {
		console.error(USAGE);
		return 2;
	}
	const state = stateDirs();
	const playbook = findPlaybook();
	const pi = findPi();
	const box = { state, project: findProject(process.cwd(), state, [...playbook.trusted, pi.root]), pi, readFiles: playbook.readFiles };
	writeSettings(state, playbook);
	const problems = (await Promise.all([checkBox(box), checkPlaybook(box, playbook)])).flat();
	for (const problem of problems) console.error(`FAIL ${problem}`);
	if (problems.length) return 1;
	console.log(`box held: Pi ${box.pi.version}, project ${box.project}`);
	console.log(`playbook loaded: ${playbook.skills.length} skills, push gate on, from ${playbook.root}`);
	return 0;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`pitter: ${error.message}`);
	process.exitCode = 1;
}
