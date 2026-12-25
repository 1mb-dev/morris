// Playbook rules, made mechanical: warn when work starts on a dirty tree, run the project's own
// check before the agent settles, handing a failure back once, and hold a forge arc to its record.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { matchesKey } from "@earendil-works/pi-tui";
import { hasRecord, opened, unopenedFinders } from "./forge.js";
import { addFreshReview } from "./fresh-review.js";
import { inBox } from "./in-box.js";
import { addPipefail } from "./pipes.js";
import { runCheck } from "./run-check.js";

const CHECK_TIMEOUT_MS = 300_000;

// Session entries: the tree as the agent last left it, the check that the owner last heard of, and
// the request for a forge record.
const TREE = "morris-tree";
const CHECK = "morris-vouched";
const RECORD = "morris-record";

// Changes when the file does. Never throws: the agent decides what is there, and an error here would
// skip the check.
function stamp(path) {
	try {
		const file = lstatSync(path);
		return `${file.size} ${file.mtimeMs}`;
	} catch (error) {
		return error.code;
	}
}

export default function (pi) {
	// Not thrown: Pi would answer an extension that fails to load with advice to start without any.
	if (!inBox()) {
		console.error("morris: this would start the agent outside the box, so it does not start. From the project's folder, run morris -c to go on with its last session.");
		process.exit(1);
	}
	addFreshReview(pi, () => root, say);
	addPipefail(pi);

	let root; // the git top level, or the folder itself outside git
	let settled; // the state of the tree the last time there was nothing left to say about it
	let touched = false; // outside git, whether a tool ran since then
	let handedBack = false;
	let forgeWork = false; // work was done that the finder notice has not covered yet
	let built; // the project's files the last time the finder notice looked
	let hasBuilt = false; // they changed since, and the notice has not covered it yet
	let noticed = ""; // the finders last named to the owner
	let known; // the project's check as the owner last saw it
	let vouched; // the text of the check when a verdict last named it, or at the start
	let verdict; // the last word on this request, held until nothing can follow it
	let cut = false; // whether the agent's last message stopped at the token limit
	let blocked = false; // whether the owner was told of a blocked command in this request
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
			hash.update(stamp(join(root, entry.slice(3))));
		}
		return hash.digest("hex");
	}

	// The files, committed or not, without the two places that a plan alone changes.
	async function projectFiles() {
		const parts = [];
		for (const args of [["ls-files", "-s"], ["diff"], ["ls-files", "-z", "--others", "--exclude-standard"]]) {
			parts.push((await git(...args, "--", ".", ":(exclude,top)todos", ":(exclude,top).gitignore")) ?? "");
		}
		for (const name of parts[2].split("\0").filter(Boolean)) {
			parts.push(stamp(join(root, name)));
		}
		return parts.join("\0");
	}

	async function settle() {
		built = await projectFiles();
		settled = await fingerprint();
		touched = false;
	}

	// The owner's choice sits in .git/config, which the box keeps the agent out of. Only that
	// file counts: the agent can write the user-level git settings inside the box. `text` is
	// what the command runs, where the agent can edit it.
	async function findCheck() {
		const chosen = (await git("config", "--local", "--no-includes", "morris.check"))?.trim();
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

	// On one line: a line break in text the agent wrote could pass for a notice of ours.
	function say(ctx, message, type = "warning") {
		const text = message.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
		if (ctx.hasUI) ctx.ui.notify(text, type);
		else console.error(`morris: ${text}`);
	}

	// Whether the work differs from what the last verdict was about.
	const moved = (now) => (now === undefined ? touched : now !== settled);

	function vouch(text) {
		if (text !== vouched) pi.appendEntry(CHECK, { text });
		vouched = text;
	}

	async function giveVerdict(ctx) {
		let given = verdict;
		verdict = undefined;
		if (!given) return;
		handedBack = false; // here and not at a queued message, which can come before the owner has heard of the failure
		if (given.passed && moved(await fingerprint())) given = { text: "not checked: files may have changed after the check passed" };
		// With no screen, a script that started morris has only the exit status to go by.
		if (given.failed && !ctx.hasUI) process.exitCode = 1;
		if (!given.printOnly || !ctx.hasUI) say(ctx, given.text, given.passed && !given.changed ? "info" : "warning");
		if (given.check) vouch(given.check); // last: it throws when the session cannot be saved
	}

	// Pi's own run is over by now, so its Escape no longer reaches anything: listen for it here.
	async function run(ctx, command) {
		running = runCheck(command, { cwd: root, timeoutMs: CHECK_TIMEOUT_MS });
		let unlisten;
		if (ctx.hasUI) {
			ctx.ui.setStatus("morris", `running ${command} (Esc to stop)`);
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
			if (ctx.hasUI) ctx.ui.setStatus("morris", undefined);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		root = ctx.cwd;
		root = (await git("rev-parse", "--show-toplevel"))?.trimEnd() || ctx.cwd;
		await settle();
		// Pi answers an untrusted project with advice to use /trust, which the box makes it crash on.
		if (ctx.hasUI && !ctx.isProjectTrusted()) {
			say(ctx, "ignore Pi's advice to use /trust. morris never loads a project's own Pi settings or extensions, and saving a choice there closes Pi.");
		}
		const dirty = (await git("status", "--porcelain"))?.split("\n").filter(Boolean).length;
		const left = ctx.sessionManager.getEntries().findLast((entry) => entry.customType === TREE)?.data;
		if (dirty && settled !== left) say(ctx, `${dirty} uncommitted change(s) here already. Commit or stash them first, or you cannot tell the agent's work from yours.`);
		const check = await findCheck();
		const told = ctx.sessionManager.getEntries().findLast((entry) => entry.customType === CHECK)?.data;
		known = told ? told.text && told : check;
		vouched = known?.text;
		if (!told) pi.appendEntry(CHECK, { text: vouched });
		if (!check) say(ctx, "no check found for this project, so nothing backs up \"done\". Set one: git config morris.check '<command>'");
	});

	pi.on("agent_settled", async (_event, ctx) => {
		verdict ??= handedBack
			? { failed: true, text: "not done: the project's check did not pass, and the run did not finish" }
			: { printOnly: true, text: "not checked: the run did not finish" };
		await giveVerdict(ctx);
		const now = await fingerprint();
		if (now) pi.appendEntry(TREE, now);
	});

	pi.on("session_shutdown", () => running?.stop());

	// Not before_agent_start, which does not fire for a message queued while the agent works.
	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "user") return;
		blocked = false;
		await giveVerdict(ctx);
	});

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") cut = event.message.stopReason === "length";
	});

	pi.on("tool_execution_start", () => {
		touched = true;
	});

	// A tool that ran has a duration, so output that only quotes the gate does not count. The command
	// is not repeated: it is the agent's text.
	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx.hasUI || blocked || !event.isError || event.durationMs !== undefined) return;
		const reason = event.result?.content?.[0]?.text ?? "";
		if (!reason.startsWith("external-action-gate")) return;
		blocked = true;
		const asked = reason.startsWith("external-action-gate:") && !reason.includes("command not inspected");
		say(ctx, asked ? "blocked: a command was stopped by the push gate" : "blocked: the push gate failed, so a command was not run");
	});

	// Returns what to tell the agent, or sets the verdict.
	async function checkWork(ctx) {
		verdict = undefined;
		const found = await findCheck();
		if (known && found?.text !== known.text) {
			say(ctx, `the project's check changed. It was: ${JSON.stringify(known.text)}. It is now: ${found ? JSON.stringify(found.text) : "gone"}`);
		}
		known = found;
		if (!found) {
			verdict = handedBack
				? { failed: true, text: "not done: the project's check did not pass, and now it is gone" }
				: { printOnly: true, text: `not checked: ${vouched ? "the project's check is gone" : "no check found"}` };
			return undefined;
		}

		const { command, text: check } = found;
		const changed = check !== vouched && "the check itself is new or changed";
		const began = performance.now();
		const { ended, code, output } = await run(ctx, command);
		const seconds = Math.round((performance.now() - began) / 1000) || "under 1";
		if (ended === "passed") {
			handedBack = false;
			verdict = { check, changed, passed: true, text: `checked: \`${command}\` passed (${seconds} s)${changed ? `, but ${changed}` : ""}` };
			return undefined;
		}
		if (ended === "stopped") {
			verdict = handedBack
				? { failed: true, text: "not done: the project's check did not pass, and its next run was stopped" }
				: { text: `not checked: \`${command}\` was stopped` };
			return undefined;
		}
		const why = ended === "timeout" ? `did not finish in ${CHECK_TIMEOUT_MS / 60_000} minutes` : code === null ? "was killed" : `failed (exit ${code})`;
		if (handedBack) {
			verdict = { check, failed: true, text: `not done: after one more turn, \`${command}\` still ${why}${changed ? `; ${changed}` : ""}` };
			return undefined;
		}
		handedBack = true;
		return `The project's check ${why}, so this is not done.\n\n$ ${command}\n${output}\n\nFix the cause, or say plainly that it fails and why. Do not weaken the check.`;
	}

	function checkForge(ctx) {
		const entries = ctx.sessionManager.getEntries();
		const files = opened(entries);
		const worked = forgeWork;
		forgeWork = false;
		const didBuild = hasBuilt;
		hasBuilt = false;
		if (!files.has("pb-forge") || !worked) return undefined;
		// The session's own start: an arc may have been closed before a resume.
		const began = Date.parse(ctx.sessionManager.getHeader()?.timestamp) || 0;
		let recorded = entries.some((entry) => entry.customType === RECORD);
		try {
			recorded ||= hasRecord(root, began);
		} catch (error) {
			recorded = true;
			say(ctx, `forge: the record could not be looked for: ${JSON.stringify(error.message)}`);
			pi.appendEntry(RECORD); // told once; last: it throws when the session cannot be saved
		}
		if (!recorded) {
			forgeWork = true; // the notice below still has to cover it
			hasBuilt = didBuild;
			if (cut) return undefined; // it cannot be given again, which is what the request asks for
			return "You opened pb-forge, and it has no record: there is no file for this deliverable under todos/forge/. Write it now, as pb-forge describes it, and see that git ignores todos/. Do nothing else. Then end with your last message again, its questions included.";
		}
		if (!didBuild) return undefined;
		const missing = unopenedFinders(files);
		const names = missing.join(" and ");
		if (names && names !== noticed) say(ctx, `forge: ${names} not opened in this session. Self-gate asks for ${missing.length > 1 ? "them" : "it"} every time. Next: ${missing.map((name) => `/skill:${name}`).join(", then ")}`);
		noticed = names;
		return undefined;
	}

	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return undefined;
		const hand = (customType, content) => ({ entries: [...event.entries, { type: "custom_message", customType, content, display: true }], continue: true });
		const now = await fingerprint();
		if (moved(now)) {
			forgeWork = true;
			if (now === undefined || (await projectFiles()) !== built) hasBuilt = true;
			let failure;
			try {
				failure = await checkWork(ctx);
			} catch (error) {
				verdict = { failed: true, text: `not done: the check could not be run: ${JSON.stringify(error.message)}` };
				return undefined;
			}
			if (failure) return hand("morris-check", failure);
			await settle();
		}
		if (cut && !verdict?.failed) verdict = { failed: true, text: "not done: the agent's reply was cut off" };
		const request = checkForge(ctx);
		if (request) return hand(RECORD, request);
		verdict ??= { printOnly: true, text: `not checked: ${now === undefined ? "nothing changed" : "git sees no new change"}` };
		return undefined;
	});
}
