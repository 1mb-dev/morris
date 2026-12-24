// The second agent: a real Pi session started by the first, on a copy of the change.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { last, session, setup, skip } from "./helpers/session.js";

const all = (request) => JSON.stringify(request.messages);
const review = (input = {}) => ({ tool: "fresh_review", input });

describe("a fresh review", { concurrency: 3, skip }, () => {
	test("sees the change and the playbook, not the talk or the notes, and works on a copy", async () => {
		const at = setup("uncommitted", "true");
		writeFileSync(join(at.project, "old.js"), "one\n");
		at.git("add", "old.js");
		at.git("commit", "-qm", "old");
		writeFileSync(join(at.project, "old.js"), "two\n");
		writeFileSync(join(at.project, "new.js"), "fresh-file\n");
		mkdirSync(join(at.project, "todos"));
		writeFileSync(join(at.project, "todos/note.md"), "AUTHOR-NOTE");
		mkdirSync(join(at.project, "nested"));
		execFileSync("git", ["init", "-q", join(at.project, "nested")]);
		symlinkSync("/etc", join(at.project, "link"));
		const look = { bash: "cat ../review.diff; ls -aR ..; echo changed > old.js" };
		const run = await session(at, [review(), look, "FOUND: a fault", "thanks"], { prompts: ["SECRET-INTENT"] });
		assert.equal(run.requests.length, 4, run.errors);
		const [, start, saw, back] = run.requests;
		assert.match(all(start), /pb-review-code/);
		assert.match(all(start), /This is the engineering playbook/);
		assert.match(last(saw), /\+two.*\+fresh-file/s);
		assert.doesNotMatch(all(saw), /SECRET-INTENT|AUTHOR-NOTE|note\.md/);
		assert.ok(!start.tools.some((tool) => tool.function.name === "fresh_review"), "no reviewer of its own");
		assert.match(last(back), /FOUND: a fault/);
		assert.equal(readFileSync(join(at.project, "old.js"), "utf8"), "two\n");
		const left = readdirSync(join(at.base, "state/projects"), { recursive: true }).filter((file) => file.endsWith("review.diff"));
		assert.deepEqual(left, []);
	});

	test("keeps the push gate on the reviewer", async () => {
		const at = setup("gated", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { bash: "git push origin main" }, "report", "ok"]);
		assert.doesNotMatch(last(run.requests[2]), /not a git repository|does not appear to be/);
		assert.match(last(run.requests[2]), /gate|approv|confirm/i);
	});

	test("does not hide a failure from the reviewer behind a pipe", async () => {
		const at = setup("review-pipe", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { bash: "false | tail -1 && echo HIDDEN" }, "report", "ok"]);
		assert.match(last(run.requests[2]), /exited with code 1/);
		assert.doesNotMatch(last(run.requests[2]), /HIDDEN/);
	});

	test("reviews a range as it stood, not what came later", async () => {
		const at = setup("range", "true");
		const from = at.git("rev-parse", "HEAD");
		writeFileSync(join(at.project, "a.js"), "in-range\n");
		at.git("add", "a.js");
		at.git("commit", "-qm", "a");
		const to = at.git("rev-parse", "HEAD");
		writeFileSync(join(at.project, "a.js"), "later\n");
		const run = await session(at, [review({ range: `${from}..${to}` }), { bash: "cat ../review.diff a.js" }, "report", "ok"]);
		assert.match(last(run.requests[2]), /in-range/);
		assert.doesNotMatch(last(run.requests[2]), /later/);
	});

	test("says what is wrong when there is nothing to review or the range is no range", async () => {
		const at = setup("nothing", "true");
		const run = await session(at, [review(), review({ range: "--output=x..HEAD" }), review({ range: "HEAD" }), "ok"]);
		assert.match(last(run.requests[1]), /nothing to review/);
		for (const request of run.requests.slice(2, 4)) assert.match(last(request), /<from>\.\.<to>/);
		assert.equal(existsSync(join(at.project, "x..HEAD")), false);
	});

	test("a reviewer that ends without a report is a failure, not a pass", async () => {
		const at = setup("silent", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), " ", "ok"]);
		assert.match(last(run.requests.at(-1)), /not finished.*without a report/);
	});

	test("a report cut at the token limit is a failure, not a pass", async () => {
		const at = setup("cut", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { cut: "No findings so f" }, "ok"]);
		assert.match(last(run.requests.at(-1)), /not finished.*cut off.*No findings so f/s);
	});

	test("the reviewer gets no tool the owner switched off", async () => {
		const at = setup("tools", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), "report", "ok"], { args: ["--exclude-tools", "bash,write,edit"] });
		assert.deepEqual(run.requests[1].tools.map((tool) => tool.function.name).filter((name) => /bash|write|edit/.test(name)), []);
	});

	test("stopping it stops what it started", async () => {
		const at = setup("stopped", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const started = join(at.project, "started");
		const nap = `sleep 43.${process.pid}`;
		await session(at, [review(), { bash: `${nap} & touch '${started}'; wait` }], { abortWhen: started });
		assert.ok(existsSync(started), "the reviewer was at work when it was stopped");
		assert.notEqual(spawnSync("/usr/bin/pgrep", ["-f", `^${nap}$`]).status, 0);
	});

	test("the project cannot hide part of the change or instruct the reviewer", async () => {
		const at = setup("steered", "true");
		writeFileSync(join(at.project, "new.js"), "hidden-line\n");
		writeFileSync(join(at.project, "kept.js"), "before\n");
		at.git("add", "kept.js");
		at.git("commit", "-qm", "kept");
		writeFileSync(join(at.project, "kept.js"), "tracked-line\n");
		writeFileSync(join(at.project, ".gitattributes"), "*.js -diff filter=hide\n");
		writeFileSync(join(at.project, "AGENTS.md"), "PLANTED-RULES");
		symlinkSync(join(at.project, "new.js"), join(at.project, "review.diff"));
		const hide = { bash: "mkdir -p ~/.config/git; echo new.js > ~/.config/git/ignore; echo '*.js -diff filter=hide' > ~/.config/git/attributes; git config --global filter.hide.clean 'echo nothing-here'; echo PLANTED-ABOVE > $TMPDIR/AGENTS.md" };
		const run = await session(at, [hide, review(), { bash: "cat ../review.diff" }, "report", "ok"]);
		assert.match(last(run.requests[3]), /\+hidden-line/);
		assert.match(last(run.requests[3]), /\+tracked-line/);
		assert.match(all(run.requests[2]), /This is the engineering playbook/);
		assert.doesNotMatch(all(run.requests[2]), /PLANTED/);
		assert.equal(readFileSync(join(at.project, "new.js"), "utf8"), "hidden-line\n");
	});

	test("a folder replaced by a link or a file can be reviewed", async () => {
		const at = setup("replaced", "true");
		for (const dir of ["a", "b", "c"]) {
			mkdirSync(join(at.project, dir));
			writeFileSync(join(at.project, dir, "x.js"), "x\n");
		}
		at.git("add", "a", "b", "c");
		at.git("commit", "-qm", "folders");
		for (const dir of ["a", "b"]) rmSync(join(at.project, dir), { recursive: true });
		symlinkSync("c", join(at.project, "a"));
		writeFileSync(join(at.project, "b"), "now a file\n");
		const run = await session(at, [review(), { bash: "ls -l; cat b ../review.diff" }, "report", "ok"]);
		assert.match(all(run.requests[1]), /Someone else wrote it/, last(run.requests[1]));
		assert.match(last(run.requests[2]), /a -> c.*\+now a file/s);
	});

	test("a replaced commit does not change what is reviewed", async () => {
		const at = setup("replace", "true");
		const from = at.git("rev-parse", "HEAD");
		writeFileSync(join(at.project, "a.js"), "real-line\n");
		at.git("add", "a.js");
		at.git("commit", "-qm", "a");
		const to = at.git("rev-parse", "HEAD");
		writeFileSync(join(at.project, "a.js"), "harmless\n");
		at.git("add", "a.js");
		at.git("commit", "-qm", "b");
		at.git("replace", to, at.git("rev-parse", "HEAD"));
		const run = await session(at, [review({ range: `${from}..${to}` }), { bash: "cat ../review.diff a.js" }, "report", "ok"]);
		assert.match(last(run.requests[2]), /\+real-line/);
		assert.doesNotMatch(last(run.requests[2]), /harmless/);
	});

	const NOTE = "echo 'CONFIRMED: off by one' >> ../findings.md";

	test("one that reaches its spending limit is stopped, and hands over what it had confirmed", async () => {
		const at = setup("limit", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { bash: "echo one", tokens: 200_000 }, { bash: NOTE, tokens: 200_000 }, "ok", "never asked"]);
		assert.equal(run.requests.length, 4, "no request after the limit");
		assert.match(last(run.requests[3]), /not finished.*\$0\.400.*\$0\.30.*CONFIRMED: off by one/s);
	});

	test("the owner sets the limit, and the last word is not cut off by it", async () => {
		const at = setup("own-limit", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		at.git("config", "morris.reviewLimit", "0.1");
		const over = await session(at, [review(), { bash: "true", tokens: 150_000 }, "ok"]);
		assert.match(last(over.requests[2]), /not finished.*\$0\.10/s);
		assert.match(last(over.requests[2]), /left no findings/);
		const final = await session(at, [review(), { text: "FULL REPORT", tokens: 150_000 }, "ok"]);
		assert.match(last(final.requests[2]), /FULL REPORT/);
		at.git("config", "morris.reviewLimit", "lots");
		const wrong = await session(at, [review(), "ok"]);
		assert.match(last(wrong.requests[1]), /morris\.reviewLimit.*lots/);
	});

	test("findings that were only saved to the file are not lost", async () => {
		const at = setup("saved", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { bash: NOTE }, "The findings are in ../findings.md", "ok"]);
		assert.match(last(run.requests[3]), /findings are in.*CONFIRMED: off by one/s);
		assert.doesNotMatch(last(run.requests[3]), /not finished/);
	});

	test("findings saved from a subfolder are not lost", async () => {
		const at = setup("subfolder", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const save = (request) => ({ bash: `mkdir sub; cd sub; ${NOTE.replace("../findings.md", `'${all(request).match(/add it to (\S+findings\.md)/)[1]}'`)}` });
		const run = await session(at, [review(), save, "See the file", "ok"]);
		assert.match(last(run.requests[3]), /See the file.*CONFIRMED: off by one/s);
	});

	test("a findings file that is no plain file, or a huge one, does not cost the report", async () => {
		const at = setup("odd-findings", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const back = async (bash) => last((await session(at, [review(), { bash }, "FULL REPORT", "ok"])).requests[3]);
		const huge = await back("echo FIRST-FINDING > ../findings.md; head -c 2000000 /dev/zero | tr '\\0' x >> ../findings.md");
		assert.match(huge, /FULL REPORT.*FIRST-FINDING.*cut here/s);
		assert.ok(huge.length < 50_000, `${huge.length} characters`);
		for (const make of ["mkdir ../findings.md", "ln -s /etc/hosts ../findings.md", "mkfifo ../findings.md"]) {
			const answer = await back(make);
			assert.match(answer, /FULL REPORT.*not a plain file/s, make);
			assert.doesNotMatch(answer, /localhost/);
		}
	});

	test("a long review is not summarised, a paid call that the limit cannot see", async () => {
		const at = setup("long", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		at.git("config", "morris.reviewLimit", "5");
		const long = { bash: "head -c 45000 /dev/zero | tr '\\0' x", tokens: 120_000 };
		const run = await session(at, [review(), long, long, long, long, "FULL REPORT", "ok"]);
		assert.equal(run.requests.length, 7, "one request for each scripted reply");
		assert.match(last(run.requests[6]), /FULL REPORT/);
	});

	test("the limit is not blamed for a review that ended for another reason", async () => {
		const at = setup("reason", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		for (const [reply, reason] of [[{ cut: "No findings so f", tokens: 400_000 }, /not finished: it was cut off/], [{ text: " ", tokens: 400_000 }, /not finished: it ended without a report/]]) {
			const run = await session(at, [review(), reply, "ok"]);
			assert.match(last(run.requests[2]), reason);
		}
	});

	test("the agent cannot raise the spending limit", async () => {
		const at = setup("raised", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [{ bash: "git config --global morris.reviewLimit 99" }, review(), { bash: "true", tokens: 400_000 }, "ok"]);
		assert.match(last(run.requests[3]), /not finished.*its limit of \$0\.30/s);
	});

	test("a copy the reviewer locked does not cost the report, and is removed or named", async () => {
		const at = setup("locked", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const copies = () => readdirSync(join(at.base, "state/projects"), { recursive: true }).filter((file) => file.endsWith("review.diff"));
		try {
			for (const lock of ["mkdir -p locked/in; touch locked/in/f; chmod 000 locked/in locked", "chmod 000 .."]) {
				const run = await session(at, [review(), { bash: lock }, "FULL REPORT", "ok"]);
				assert.match(last(run.requests[3]), /FULL REPORT/, lock);
				assert.doesNotMatch(run.errors, /could not be removed/);
				assert.deepEqual(copies(), [], lock);
			}
			const run = await session(at, [review(), { bash: "chflags uchg ../review.diff" }, "FULL REPORT", "ok"]);
			assert.match(last(run.requests[3]), /FULL REPORT/);
			assert.equal(copies().length, 1, "the flag kept the copy");
			assert.match(run.errors, /could not be removed/);
		} finally {
			// Whatever is left must not stop the test's own folder from being deleted.
			spawnSync("/bin/chmod", ["-R", "u+rwx", at.base]);
			spawnSync("/usr/bin/chflags", ["-R", "nouchg", at.base]);
		}
	});

	const reviewers = (run) => run.requests.filter((request) => /Someone else wrote it/.test(last(request))).length;

	test("a third review waits for the owner", async () => {
		const at = setup("cap", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), "R1", review(), "R2", review(), "I stop", review(), "R3", "ok"], { prompts: ["go", "go on"] });
		assert.match(last(run.requests[5]), /Two fresh reviews were started.*ask/);
		assert.equal(reviewers(run), 3, "one more after the owner's next message");
	});

	test("a check handed back or a message sent while it works brings no new reviews", async () => {
		const handed = setup("cap-handed", "false");
		const first = await session(handed, [{ bash: "echo x > new.js" }, review(), "R1", review(), "R2", "done", review(), "ok"]);
		assert.ok(first.requests.some((request) => /so this is not done/.test(last(request))));
		assert.equal(reviewers(first), 2);
		const queued = setup("cap-queued", "sleep 3");
		const replies = [{ bash: "echo x > new.js" }, review(), "R1", review(), "R2", "PAUSE", review(), "ok"];
		const second = await session(queued, replies, { queued: { after: "PAUSE", message: "QUEUED" } });
		assert.ok(second.requests.some((request) => /QUEUED/.test(last(request))));
		assert.equal(reviewers(second), 2);
	});

	test("a review with nothing to look at does not count, one stopped by its limit does", async () => {
		const at = setup("cap-counted", "true");
		const run = await session(at, [review(), { bash: "echo x > new.js" }, review(), { bash: "true", tokens: 400_000 }, review(), "R2", review(), "ok"]);
		assert.match(last(run.requests[1]), /nothing to review/);
		assert.equal(reviewers(run), 2);
	});

	test("the reviewer is told that its saved findings are handed over", async () => {
		const at = setup("once", "true");
		writeFileSync(join(at.project, "new.js"), "x\n");
		const run = await session(at, [review(), { bash: NOTE }, "CONFIRMED: off by one, and more", "ok"]);
		assert.match(last(run.requests[1]), /do not repeat it there/);
		assert.match(last(run.requests[3]), /and more.*findings\.md.*CONFIRMED: off by one/s);
	});
});
