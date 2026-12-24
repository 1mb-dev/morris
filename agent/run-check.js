import { spawn } from "node:child_process";

const KEEP = 1_000; // characters of each stream, so a noisy one cannot push out the other

// Runs a shell command in a session of its own: stopping it stops everything it started, and
// it has no terminal to write over. Resolves with `ended`: "passed", "failed", "timeout" or "stopped".
export function runCheck(command, { cwd, timeoutMs }) {
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	let reason;
	const stop = (why = "stopped") => {
		reason ??= why;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if (error.code !== "ESRCH") throw error;
		}
	};
	const onExit = () => stop();
	process.on("exit", onExit);
	const timer = setTimeout(() => stop("timeout"), timeoutMs);
	const tails = { stdout: "", stderr: "" };
	for (const name of Object.keys(tails)) {
		child[name].setEncoding("utf8").on("data", (text) => (tails[name] = (tails[name] + text).slice(-KEEP)));
	}
	const done = new Promise((resolve, reject) => {
		child.on("error", reject);
		// "exit" and not "close": a background process that keeps the pipes open must not hold the agent.
		child.on("exit", (code) => setTimeout(() => {
			clearTimeout(timer);
			process.off("exit", onExit);
			child.stdout.destroy();
			child.stderr.destroy();
			const ended = reason ?? (code === 0 ? "passed" : "failed");
			resolve({ ended, code, output: [tails.stdout, tails.stderr].map((text) => text.trim()).filter(Boolean).join("\n") });
		}, 50));
	});
	return { done, stop };
}
