import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { boxed, boxEnv, findPi, findProject, profile, stateDirs, trackedFiles, xcodeApps, xcodeBin } from "../lib/box.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));

const project = join(root, "project");
mkdirSync(project);
execFileSync("git", ["init", "-q", project]);
execFileSync("git", ["-C", project, "config", "user.name", "Canary"]);
execFileSync("git", ["-C", project, "config", "user.email", "canary@example.com"]);
const box = { state: stateDirs(join(root, "state")), project, pi: findPi() };

function inBox(...command) {
	const [bin, args] = boxed(profile(box), command);
	return spawnSync(bin, args, { cwd: project, env: boxEnv(box), encoding: "utf8" });
}

test("the home, temp folders and other volumes are closed", () => {
	for (const dir of [homedir(), "/private/tmp", "/Volumes", dirname(root)]) {
		assert.equal(spawnSync("/bin/ls", [dir]).status, 0, `${dir} unboxed`);
		assert.notEqual(inBox("/bin/ls", dir).status, 0, `${dir} boxed`);
	}
});

test("git commits inside the box, and cannot plant code that runs outside it", () => {
	writeFileSync(join(project, "a.txt"), "a");
	const commit = inBox("/bin/bash", "-c", "git add a.txt && git commit -qm one && git log --format=%ae");
	assert.equal(commit.stdout.trim(), "canary@example.com", commit.stderr);
	assert.notEqual(inBox("/bin/bash", "-c", "echo x > .git/hooks/pre-commit").status, 0);
	assert.notEqual(inBox("git", "config", "core.fsmonitor", "x").status, 0);
	assert.notEqual(inBox("/bin/mv", ".git", "moved").status, 0);
	assert.equal(existsSync(join(project, ".git/hooks/pre-commit")), false);
});

test("the Xcode in use is open under any name, and a link to another folder opens nothing", () => {
	const dir = join(root, "xcode");
	const app = join(dir, "Xcode_9.app");
	mkdirSync(join(app, "Contents/Developer"), { recursive: true });
	const link = (name, to) => (symlinkSync(to, join(dir, name)), join(dir, name));
	const named = link("named", join(app, "Contents/Developer"));
	link("Xcode.app", app);
	assert.deepEqual(xcodeApps([named, join(dir, "Xcode.app/Contents/Developer")]), [app]);
	assert.deepEqual(xcodeApps([link("home", homedir()), link("root", "/"), link("bare", app), link("gone", join(dir, "none")), join(dir, "missing")]), []);
	const used = "/private/var/db/xcode_select_link";
	for (const path of [...xcodeApps(), ...(existsSync(used) ? [used] : [])]) assert.equal(inBox("/bin/ls", path).status, 0, path);
	if (existsSync(used)) assert.equal(inBox("/usr/bin/readlink", used).status, 0);
	assert.notEqual(inBox("/bin/ls", "/private/var/db").status, 0);
});

test("the git and make of the Xcode in use come before the slow ones in /usr/bin, and only from an app", () => {
	const dir = join(root, "xcode-bin");
	const bin = (app) => (mkdirSync(join(dir, app, "Contents/Developer/usr/bin"), { recursive: true }), join(dir, app, "Contents/Developer/usr/bin"));
	const [one, two] = [bin("One.app"), bin("Two.app")];
	mkdirSync(join(dir, "CommandLineTools/usr/bin"), { recursive: true });
	mkdirSync(join(dir, "Empty.app/Contents/Developer"), { recursive: true });
	const missing = join(dir, "missing");
	assert.equal(xcodeBin([missing, dirname(dirname(two)), dirname(dirname(one))]), two);
	assert.equal(xcodeBin([join(dir, "CommandLineTools"), dirname(dirname(one))]), undefined, "the owner chose the Command Line Tools");
	assert.equal(xcodeBin([join(dir, "Empty.app/Contents/Developer")]), undefined);
	assert.equal(xcodeBin([missing]), undefined);

	const used = xcodeBin();
	if (!used) return;
	const before = process.env.PATH;
	process.env.PATH = "/usr/libexec:/usr/bin:/bin";
	try {
		const path = boxEnv(box).PATH.split(":");
		assert.equal(path.indexOf(used), path.indexOf("/usr/bin") - 2);
		assert.ok(path.indexOf("/usr/libexec") < path.indexOf(used), "what the owner has earlier still wins");
		assert.equal(inBox("/bin/bash", "-c", "command -v make && make --version >/dev/null").stdout.trim(), join(used, "make"));
		assert.ok(!boxEnv({ ...box, project: xcodeApps()[0] }).PATH.includes(used), "the agent can write there");
	} finally {
		process.env.PATH = before;
	}
});

test("AppleScript cannot reach apps outside the box", () => {
	const script = 'tell application "Finder" to get name of startup disk';
	assert.notEqual(inBox("/usr/bin/osascript", "-e", script).status, 0);
});

test("the environment carries no inherited secrets", () => {
	process.env.MORRIS_TEST_TOKEN = "secret";
	const env = boxEnv(box);
	delete process.env.MORRIS_TEST_TOKEN;
	assert.equal(env.MORRIS_TEST_TOKEN, undefined);
	assert.equal(env.SSH_AUTH_SOCK, undefined);
	assert.equal(env.PI_SKIP_VERSION_CHECK, "1");
	assert.equal(env.HOME, box.state.home);
	const path = env.PATH.split(":");
	const shims = join(import.meta.dirname, "../agent/bin");
	assert.equal(path.indexOf(shims), path.indexOf("/usr/bin") - 1, "beside the command it stands in for");
	assert.ok(!path.some((dir) => dir !== shims && dir.startsWith(homedir())));
});

test("a morris in a folder that would split PATH does not start", () => {
	const copy = join(root, "co:lon");
	for (const part of ["agent", "bin", "lib", "package.json"]) cpSync(join(import.meta.dirname, "..", part), join(copy, part), { recursive: true });
	symlinkSync(box.pi.modules, join(copy, "node_modules"));
	const { status, stderr } = spawnSync(process.execPath, [join(copy, "bin/morris.js"), "check"], { cwd: project, encoding: "utf8", env: { ...process.env, MORRIS_DIR: join(root, "colon-state") } });
	assert.match(stderr, /cannot run from a folder with ":"/);
	assert.equal(status, 1);
});

test("a node in a folder that would split PATH is refused too", () => {
	const node = process.execPath;
	process.execPath = join(root, "no:de/bin/node");
	try {
		assert.throws(() => boxEnv(box), /cannot run from a folder with ":".*no:de/);
	} finally {
		process.execPath = node;
	}
});

test("mktemp's stand-in uses the project's temp folder and leaves a template where it was", () => {
	const run = (...args) => spawnSync(join(import.meta.dirname, "../agent/bin/mktemp"), args, { encoding: "utf8", env: { TMPDIR: box.state.tmp } }).stdout?.trim() ?? "";
	for (const args of [["-u"], ["-d", "-u"], ["-u", "-t", "foo"], ["-dut", "foo"]]) assert.equal(dirname(run(...args)), box.state.tmp, args.join(" "));
	assert.match(run("-u", "foo.XXXX"), /^foo\.\w{4}$/);
	assert.equal(dirname(run("-u", join(project, "foo.XXXX"))), project);
	assert.equal(dirname(run("-u", "-p", project, "foo.XXXX")), project);
});

test("folders that would open the home or morris's own state are refused", () => {
	for (const dir of [homedir(), "/", dirname(homedir()), box.state.root, box.state.agent, root]) {
		assert.throws(() => findProject(dir, box.state), /too wide/, dir);
	}
	mkdirSync(join(project, "sub"), { recursive: true });
	assert.equal(findProject(join(project, "sub"), box.state), project);
});

test("a worktree is refused, since its git data sits outside the box", () => {
	const tree = join(root, "tree");
	execFileSync("git", ["-C", project, "worktree", "add", "-q", "--orphan", "-b", "other", tree]);
	assert.throws(() => findProject(tree, box.state), /use the main checkout/);
});

test("only tracked files that are real files are opened", () => {
	const repo = join(root, "clone");
	mkdirSync(join(repo, "todos"), { recursive: true });
	writeFileSync(join(repo, "cmd.md"), "x");
	writeFileSync(join(repo, "todos/note.md"), "x");
	symlinkSync("todos/note.md", join(repo, "sly.md"));
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "add", "cmd.md", "sly.md"]);
	assert.deepEqual(trackedFiles(repo), [join(repo, "cmd.md")]);
});

test("Pi is morris's own copy, in the version named in package.json", () => {
	const own = join(root, "own");
	const pi = join(own, "node_modules/@earendil-works/pi-coding-agent");
	assert.throws(() => findPi(own), /Pi 1\.11\.0, which comes with morris, is missing from .*: install morris again/);
	mkdirSync(pi, { recursive: true });
	writeFileSync(join(pi, "package.json"), JSON.stringify({ version: "9.9.9", bin: { pi: "cli.js" } }));
	assert.throws(() => findPi(join(own, "lib/node_modules/morris")), /is Pi 9\.9\.9, and morris needs 1\.11\.0/);
	assert.equal(box.pi.version, "1.11.0");
	assert.equal(box.pi.modules, realpathSync(join(import.meta.dirname, "../node_modules")));
});

test("the box can read what Pi loads, and the rest of the folder morris is in stays closed", () => {
	const beside = dirname(box.pi.modules);
	assert.equal(inBox("/bin/ls", box.pi.modules).status, 0);
	assert.notEqual(inBox("/bin/ls", beside).status, 0);
	assert.notEqual(inBox("/bin/cat", join(beside, "package.json")).status, 0);
	assert.notEqual(inBox("/usr/bin/touch", join(box.pi.modules, "planted")).status, 0);
});
