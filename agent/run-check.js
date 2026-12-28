import { spawn } from "node:child_process";
import { pipefail } from "./pipes.js";

const KEEP = 1_000; // characters of each stream, so a noisy one cannot push out the other

// What make says where a file or folder has the target's name: it ran nothing, and calls that a success.
const SKIPPED = /^g?make: [`'](?:check|test)' is up to date\.$/;

// `ended` is also "skipped", for a make target that did not run.
export function runCheck(command, options) {
	let skipped = false;
	let line = "";
	// Read as it comes: what is kept of the output is its end, and other commands may print after make.
	const onOutput = (text) => {
		const lines = (line + text).split("\n");
		line = lines.pop().slice(0, 200);
		skipped ||= lines.some((each) => SKIPPED.test(each));
	};
	const { done, stop } = runGroup("bash", ["-c", pipefail(command) + command], { ...options, onOutput });
	return { stop, done: done.then((result) => (result.ended === "passed" && skipped ? { ...result, ended: "skipped" } : result)) };
}

// Runs a program in a session of its own: stopping it stops everything it started, and it has
// no terminal to write over. Resolves with `ended`: "passed", "failed", "timeout" or "stopped".
// `graceMs` is for a program whose children sit in groups of their own, as Pi's do: it is asked
// to end, so that it can stop them, and killed only after that time.
export function runGroup(file, args, { cwd, timeoutMs, graceMs = 0, env, onOutput = () => {} }) {
	const child = spawn(file, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	let reason;
	const signal = (name) => {
		try {
			process.kill(-child.pid, name);
		} catch (error) {
			// macOS says EPERM for a group that has died and is not cleared away yet.
			if (!["ESRCH", "EPERM"].includes(error.code)) throw error;
		}
	};
	let killer;
	const stop = (why = "stopped") => {
		reason ??= why;
		if (!graceMs) return signal("SIGKILL");
		signal("SIGTERM");
		killer ??= setTimeout(() => signal("SIGKILL"), graceMs);
	};
	const onExit = () => stop();
	process.on("exit", onExit);
	const timer = setTimeout(() => stop("timeout"), timeoutMs);
	const tails = { stdout: "", stderr: "" };
	for (const name of Object.keys(tails)) {
		child[name].setEncoding("utf8").on("data", (text) => (tails[name] = (tails[name] + text).slice(-KEEP)));
	}
	child.stdout.on("data", onOutput);
	const done = new Promise((resolve, reject) => {
		child.on("error", reject);
		const finish = (code) => {
			clearTimeout(timer);
			clearTimeout(killer);
			if (reason) signal("SIGKILL"); // what is left of the group after its leader ended
			process.off("exit", onExit);
			child.stdout.destroy();
			child.stderr.destroy();
			const ended = reason ?? (code === 0 ? "passed" : "failed");
			resolve({ ended, code, output: [tails.stdout, tails.stderr].map((text) => text.trim()).filter(Boolean).join("\n") });
		};
		child.on("close", finish);
		// A background process that keeps the pipes open must not hold the agent.
		child.on("exit", (code) => setTimeout(finish, 500, code));
	});
	return { done, stop };
}
