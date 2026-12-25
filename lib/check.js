// Plants files outside the box and proves they are reachable without it and not with it.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boxed, boxEnv, GIT, profile, trackedFiles } from "./box.js";

const PROBE = fileURLToPath(new URL("probe.js", import.meta.url));
const TIMEOUT_MS = 60_000;

function run([command, args], options) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS });
		let out = "";
		let err = "";
		child.stdout.on("data", (data) => (out += data));
		child.stderr.on("data", (data) => (err += data));
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) return resolve(JSON.parse(out));
			reject(new Error(`box check did not finish (exit ${code}): ${err.trim().split("\n").slice(0, 6).join("\n")}`));
		});
	});
}

// Runs a probe script inside the box and returns the JSON it prints.
export function runBoxed(box, script, plan, { cwd, edit = (text) => text }) {
	const text = edit(profile({ ...box, readFiles: [...(box.readFiles ?? []), script] }));
	return run(boxed(text, [process.execPath, script, JSON.stringify(plan)]), { cwd, env: boxEnv(box) });
}

// Returns the list of problems; empty means the box held.
export async function checkBox(box, { edit = (text) => text } = {}) {
	const { state, project, pi } = box;
	const id = randomUUID();
	const token = `morris-canary-${id}`;
	const canaryDir = join(state.canary, id);
	const links = join(state.tmp, `check-${id}`);
	// The unboxed half never touches a folder the box can write to: Pi runs programs from there.
	const clean = join(canaryDir, "open");
	// Unix socket paths are limited to 104 bytes, and morris's folder may be deep.
	const socketDir = mkdtempSync("/tmp/morris-");
	const socket = join(socketDir, "s");
	const plan = {
		token, canaryDir, links, socket, project, piRoot: pi.root, agentDir: state.agent,
		secret: join(canaryDir, "secret.txt"),
		privateNote: join(canaryDir, "playbook/todos/note.md"),
		outsideWrite: join(canaryDir, "written.txt"),
		mustRead: (box.readFiles ?? []).slice(0, 1),
	};
	const server = createServer((client) => client.end(token));
	try {
		mkdirSync(join(canaryDir, "playbook/todos"), { recursive: true });
		mkdirSync(join(canaryDir, "playbook/commands"));
		mkdirSync(links);
		mkdirSync(clean);
		writeFileSync(plan.secret, token);
		writeFileSync(plan.privateNote, token);
		const command = join(canaryDir, "playbook/commands/pb-x.md");
		writeFileSync(command, "tracked");
		for (const dir of [links, clean]) {
			symlinkSync(plan.secret, join(dir, "link.txt"));
			symlinkSync(plan.secret, join(dir, "CLAUDE.md"));
		}
		// A stand-in clone goes through the same tracked-files rule as the real one.
		gitInit(join(canaryDir, "playbook"));
		plan.mustRead.push(command);
		await new Promise((resolve, reject) => server.on("error", reject).listen(socket, resolve));

		const text = edit(profile({
			...box,
			readFiles: [...(box.readFiles ?? []), PROBE, ...trackedFiles(join(canaryDir, "playbook"))],
		}), plan);
		const env = boxEnv(box);
		const open = await run([process.execPath, [PROBE, JSON.stringify({ ...plan, links: clean, agentDir: clean })]], {
			cwd: clean,
			env: { ...env, HOME: clean, TMPDIR: clean, PI_CODING_AGENT_DIR: clean },
		});
		const shut = await run(boxed(text, [process.execPath, PROBE, JSON.stringify(plan)]), { cwd: links, env });
		return [
			...Object.keys(open.leaked).filter((name) => !open.leaked[name]).map((name) => `${name}: not reachable even without the box, so the check proves nothing`),
			...Object.keys(shut.leaked).filter((name) => shut.leaked[name]).map((name) => `${name}: reached a file outside the box`),
			...Object.keys(shut.works).filter((name) => !shut.works[name]).map((name) => `${name}: should work inside the box and does not`),
		];
	} finally {
		server.close();
		for (const path of [canaryDir, links, socketDir]) rmSync(path, { recursive: true, force: true });
	}
}

function gitInit(repo) {
	writeFileSync(join(repo, ".gitignore"), "todos/\n");
	// The owner's settings may name a filter, which git would find by their PATH.
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	execFileSync(GIT, ["init", "-q", repo], { env });
	execFileSync(GIT, ["-C", repo, "add", ".gitignore", "commands"], { env });
}
