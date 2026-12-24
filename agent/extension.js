// Two playbook rules, made mechanical: warn when work starts on a dirty tree, and run the
// project's own check before the agent settles, handing a failure back once.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CHECK_TIMEOUT_MS = 300_000;
const TAIL = 2_000;

export default function (pi) {
	let settled; // the state of the tree the last time there was nothing left to say about it
	let handedBack = false;
	let known; // the project's check as the owner last saw it

	const git = async (cwd, ...args) => {
		const run = await pi.exec("git", args, { cwd });
		return run.code === 0 ? run.stdout : undefined;
	};

	// Changes when a tracked or untracked file does, or a commit lands.
	async function fingerprint(cwd) {
		const status = await git(cwd, "status", "--porcelain", "-z", "-uall");
		if (status === undefined) return undefined;
		const hash = createHash("sha256").update(status);
		hash.update((await git(cwd, "rev-parse", "HEAD")) ?? "").update((await git(cwd, "diff", "HEAD")) ?? "");
		for (const entry of status.split("\0").filter((line) => line.startsWith("?? "))) {
			const file = statSync(join(cwd, entry.slice(3)), { throwIfNoEntry: false });
			if (file) hash.update(`${file.size} ${file.mtimeMs}`);
		}
		return hash.digest("hex");
	}

	// The owner's choice sits in .git/config, which the box keeps the agent out of. Only that
	// file counts: the agent can write the user-level git settings inside the box. `text` is
	// what the command runs, where the agent can edit it.
	async function findCheck(cwd) {
		const chosen = (await git(cwd, "config", "--local", "--no-includes", "pitter.check"))?.trim();
		if (chosen) return { command: chosen, text: chosen };
		if (existsSync(join(cwd, "package.json"))) {
			try {
				const text = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts?.test;
				if (text && !text.includes("no test specified")) return { command: "npm test", text };
			} catch {
				// A broken package.json has no check to offer; the agent may be halfway through writing it.
			}
		}
		if (existsSync(join(cwd, "Makefile"))) {
			const [text, target] = readFileSync(join(cwd, "Makefile"), "utf8").match(/^(check|test):.*(?:\n\t.*)*/m) ?? [];
			if (target) return { command: `make ${target}`, text };
		}
		return undefined;
	}

	function say(ctx, text) {
		if (ctx.hasUI) ctx.ui.notify(text, "warning");
		else console.error(`pitter: ${text}`);
	}

	pi.on("session_start", async (_event, ctx) => {
		settled = await fingerprint(ctx.cwd);
		const dirty = (await git(ctx.cwd, "status", "--porcelain"))?.split("\n").filter(Boolean).length;
		if (dirty) say(ctx, `${dirty} uncommitted change(s) here already. Commit or stash them first, or you cannot tell the agent's work from yours.`);
		known = await findCheck(ctx.cwd);
		if (!known) say(ctx, "no check found for this project, so nothing backs up \"done\". Set one: git config pitter.check '<command>'");
	});

	pi.on("before_agent_start", () => {
		handedBack = false;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return undefined;
		const now = await fingerprint(ctx.cwd);
		if (now !== undefined && now === settled) return undefined;
		const found = await findCheck(ctx.cwd);
		if (known && found?.text !== known.text) {
			say(ctx, `the agent changed the project's check. It was: ${known.text}. It is now: ${found?.text ?? "gone"}`);
		}
		known = found;
		if (!found) return undefined;
		const check = found.command;

		const run = await pi.exec("bash", ["-c", check], { cwd: ctx.cwd, timeout: CHECK_TIMEOUT_MS, signal: ctx.signal });
		if (run.code === 0) {
			settled = await fingerprint(ctx.cwd);
			return undefined;
		}
		const why = run.killed ? "was stopped before it finished" : `failed (exit ${run.code})`;
		if (handedBack) {
			say(ctx, `not done: \`${check}\` still ${why} after the agent had one more turn.`);
			return undefined;
		}
		handedBack = true;
		return {
			entries: [...event.entries, {
				type: "custom_message",
				customType: "pitter-check",
				content: `The project's check ${why}, so this is not done.\n\n$ ${check}\n${`${run.stdout}\n${run.stderr}`.trim().slice(-TAIL)}\n\nFix the cause, or say plainly that it fails and why. Do not weaken the check.`,
				display: true,
			}],
			continue: true,
		};
	});
}
