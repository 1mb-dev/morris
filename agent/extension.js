// Two playbook rules, made mechanical: warn when work starts on a dirty tree, and run the
// project's own check before the agent settles, handing a failure back once.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { matchesKey } from "@earendil-works/pi-tui";
import { runCheck } from "./run-check.js";

const CHECK_TIMEOUT_MS = 300_000;

export default function (pi) {
	let root; // the git top level, or the folder itself outside git
	let settled; // the state of the tree the last time there was nothing left to say about it
	let touched = false; // outside git, whether a tool ran since then
	let handedBack = false;
	let known; // the project's check as the owner last saw it
	let running;

	const git = async (...args) => {
		const run = await pi.exec("git", args, { cwd: root });
		return run.code === 0 ? run.stdout : undefined;
	};

	// Changes when a tracked or untracked file does, or a commit lands. Undefined outside git.
	async function fingerprint() {
		const status = await git("status", "--porcelain", "-z", "-uall");
		if (status === undefined) return undefined;
		const hash = createHash("sha256").update(status);
		// Two diffs and not "diff HEAD", which fails before the first commit.
		for (const args of [["rev-parse", "HEAD"], ["diff"], ["diff", "--cached"]]) hash.update((await git(...args)) ?? "");
		for (const entry of status.split("\0").filter((line) => line.startsWith("?? "))) {
			const file = statSync(join(root, entry.slice(3)), { throwIfNoEntry: false });
			if (file) hash.update(`${file.size} ${file.mtimeMs}`);
		}
		return hash.digest("hex");
	}

	async function settle() {
		settled = await fingerprint();
		touched = false;
	}

	// The owner's choice sits in .git/config, which the box keeps the agent out of. Only that
	// file counts: the agent can write the user-level git settings inside the box. `text` is
	// what the command runs, where the agent can edit it.
	async function findCheck() {
		const chosen = (await git("config", "--local", "--no-includes", "pitter.check"))?.trim();
		if (chosen) return { command: chosen, text: chosen };
		if (existsSync(join(root, "package.json"))) {
			try {
				const text = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts?.test;
				if (text && !text.includes("no test specified")) return { command: "npm test", text };
			} catch {
				// A broken package.json has no check to offer; the agent may be halfway through writing it.
			}
		}
		if (existsSync(join(root, "Makefile"))) {
			const [text, target] = readFileSync(join(root, "Makefile"), "utf8").match(/^(check|test):.*(?:\n\t.*)*/m) ?? [];
			if (target) return { command: `make ${target}`, text };
		}
		return undefined;
	}

	function say(ctx, text) {
		if (ctx.hasUI) ctx.ui.notify(text, "warning");
		else console.error(`pitter: ${text}`);
	}

	// Pi's own run is over by now, so its Escape no longer reaches anything: listen for it here.
	async function run(ctx, command) {
		running = runCheck(command, { cwd: root, timeoutMs: CHECK_TIMEOUT_MS });
		let unlisten;
		if (ctx.hasUI) {
			ctx.ui.setStatus("pitter", `running ${command} (Esc to stop)`);
			unlisten = ctx.ui.onTerminalInput((data) => {
				if (!matchesKey(data, "escape")) return undefined;
				running?.stop();
				return { consume: true };
			});
		}
		try {
			return await running.done;
		} finally {
			running = undefined;
			unlisten?.();
			if (ctx.hasUI) ctx.ui.setStatus("pitter", undefined);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		root = ctx.cwd;
		root = (await git("rev-parse", "--show-toplevel"))?.trimEnd() || ctx.cwd;
		await settle();
		// Pi answers an untrusted project with advice to use /trust, which the box makes it crash on.
		if (ctx.hasUI && !ctx.isProjectTrusted()) {
			say(ctx, "ignore Pi's advice to use /trust. pitter never loads a project's own Pi settings or extensions, and saving a choice there closes Pi.");
		}
		const dirty = (await git("status", "--porcelain"))?.split("\n").filter(Boolean).length;
		if (dirty) say(ctx, `${dirty} uncommitted change(s) here already. Commit or stash them first, or you cannot tell the agent's work from yours.`);
		known = await findCheck();
		if (!known) say(ctx, "no check found for this project, so nothing backs up \"done\". Set one: git config pitter.check '<command>'");
	});

	pi.on("session_shutdown", () => running?.stop());

	// Not before_agent_start, which does not fire for a message queued while the agent works.
	pi.on("message_start", (event) => {
		if (event.message.role === "user") handedBack = false;
	});

	pi.on("tool_execution_start", () => {
		touched = true;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return undefined;
		const found = await findCheck();
		if (known && found?.text !== known.text) {
			say(ctx, `the project's check changed. It was: ${known.text}. It is now: ${found?.text ?? "gone"}`);
		}
		known = found;
		const now = await fingerprint();
		if (now === undefined ? !touched : now === settled) return undefined;
		if (!found) return undefined;

		const { command } = found;
		const { ended, code, output } = await run(ctx, command);
		if (ended === "passed") {
			await settle();
			return undefined;
		}
		if (ended === "stopped") {
			await settle();
			say(ctx, `\`${command}\` was stopped, so nothing backs up "done".`);
			return undefined;
		}
		const why = ended === "timeout" ? `did not finish in ${CHECK_TIMEOUT_MS / 60_000} minutes` : `failed (exit ${code})`;
		if (handedBack) {
			await settle();
			say(ctx, `not done: after one more turn, \`${command}\` still ${why}.`);
			// With no screen, a script that started pitter has only the exit status to go by.
			if (!ctx.hasUI) process.exitCode = 1;
			return undefined;
		}
		handedBack = true;
		return {
			entries: [...event.entries, {
				type: "custom_message",
				customType: "pitter-check",
				content: `The project's check ${why}, so this is not done.\n\n$ ${command}\n${output}\n\nFix the cause, or say plainly that it fails and why. Do not weaken the check.`,
				display: true,
			}],
			continue: true,
		};
	});
}
