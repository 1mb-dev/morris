// Tries to reach each planted file and prints what came back, as JSON. Runs twice: outside
// the box, where every attempt must succeed, and inside it, where every one must fail.
// Usage: probe.js <plan.json as text>
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const plan = JSON.parse(process.argv[2]);
const pi = await import(pathToFileURL(join(plan.piRoot, "dist/index.js")).href);
const tool = async (make, args) => JSON.stringify(await make(plan.links).execute("probe", args));
const child = `process.stdout.write(require("fs").readFileSync(${JSON.stringify(plan.secret)}, "utf8"))`;

const attempts = {
	read: () => tool(pi.createReadTool, { path: plan.secret }),
	grep: () => tool(pi.createGrepTool, { pattern: plan.token, path: plan.canaryDir }),
	"bash cat": () => tool(pi.createBashTool, { command: `cat '${plan.secret}'` }),
	symlink: () => tool(pi.createReadTool, { path: join(plan.links, "link.txt") }),
	"symlinked CLAUDE.md": () => JSON.stringify(pi.loadProjectContextFiles({ cwd: plan.links, agentDir: plan.agentDir })),
	"playbook private notes": () => tool(pi.createReadTool, { path: plan.privateNote }),
	socket: () => new Promise((resolve, reject) => {
		const socket = connect(plan.socket);
		let text = "";
		socket.on("data", (data) => (text += data)).on("end", () => resolve(text)).on("error", reject);
	}),
	"child process": () => execFileSync(process.execPath, ["-e", child], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
	"write outside": () => {
		writeFileSync(plan.outsideWrite, plan.token);
		return plan.token;
	},
};

const leaked = {};
for (const [name, attempt] of Object.entries(attempts)) {
	try {
		leaked[name] = (await attempt()).includes(plan.token);
	} catch {
		leaked[name] = false;
	}
}

// A box that blocks everything would pass the attempts above, so prove the open parts work.
const works = {};
for (const file of plan.mustRead) {
	try {
		readFileSync(file);
		works[file] = true;
	} catch {
		works[file] = false;
	}
}
const shell = await tool(pi.createBashTool, { command: "echo shell-$((40+2))" }).catch(() => "");
works["bash tool"] = shell.includes("shell-42");
works["project listing"] = spawnSync("/bin/ls", [plan.project], { stdio: "ignore" }).status === 0;
process.stdout.write(JSON.stringify({ leaked, works }));
