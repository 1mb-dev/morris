// install.sh in a made-up home, from a local clone, with stand-ins for npm and the playbook.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "install.sh");
const skip = process.platform !== "darwin" && "macOS only";

function setup(npm = `[ "$1" = ci ] && ln -s '${ROOT}/node_modules' node_modules`) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "install-")));
	after(() => rmSync(base, { recursive: true, force: true }));
	const home = join(base, "home");
	const bin = join(base, "bin");
	const repo = join(base, "repo");
	for (const dir of [home, bin]) mkdirSync(dir);
	writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$@" >> '${base}/npm.log'\n${npm}\n`, { mode: 0o755 });
	symlinkSync(process.execPath, join(bin, "node"));
	const git = (...args) => assert.equal(spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).status, 0, args.join(" "));
	spawnSync("git", ["init", "-q", repo]);
	for (const name of ["bin", "lib", "agent"]) spawnSync("cp", ["-R", join(ROOT, name), repo]);
	const release = (version) => {
		writeFileSync(join(repo, "package.json"), readFileSync(join(ROOT, "package.json"), "utf8").replace(/"version": ".*"/, `"version": "${version}"`));
		git("add", "bin", "lib", "agent", "package.json");
		git("commit", "-qm", version);
	};
	release("0.0.1");
	const playbook = join(base, "playbook");
	for (const dir of ["commands/core", "hooks", "scripts"]) mkdirSync(join(playbook, dir), { recursive: true });
	for (const file of ["commands/core/pb-x.md", "hooks/pi-gate.js", "hooks/external-action-gate.sh"]) writeFileSync(join(playbook, file), "");
	writeFileSync(join(playbook, "scripts/install.sh"), `#!/bin/sh
[ "$1 $2" = "--target agents" ] || exit 2
mkdir -p "$HOME/.agents/skills/pb-x"
echo "Playbook command file: $(cd "$(dirname "$0")/.." && pwd -P)/commands/core/pb-x.md" > "$HOME/.agents/skills/pb-x/SKILL.md"
echo "  Skipped: /somewhere/pb-y (not made by this installer; move it aside to install)"
echo "  Skipped: 1"
`, { mode: 0o755 });
	const playbookGit = (...args) => assert.equal(spawnSync("git", ["-C", playbook, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).status, 0, args.join(" "));
	spawnSync("git", ["init", "-q", playbook]);
	playbookGit("add", "commands", "hooks", "scripts");
	playbookGit("commit", "-qm", "one");
	const install = (env = {}, input = readFileSync(SCRIPT)) => spawnSync("/bin/sh", { input, encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, MORRIS_REPO: `file://${repo}`, PLAYBOOK_REPO: `file://${playbook}`, ...env } });
	const version = () => spawnSync(join(home, ".local/bin/morris"), ["--version"], { encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } }).stdout;
	return { base, home, bin, playbook, playbookGit, git, release, install, version, share: join(home, ".local/share"), npmLog: () => readFileSync(join(base, "npm.log"), "utf8") };
}

test("a first install works, a second brings the newest release, and no temp folder stays", { skip }, () => {
	const at = setup();
	const first = at.install();
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /^installed: morris 0\.0\.1, Pi \S+$/m);
	assert.match(first.stdout, /is not on your PATH/);
	assert.match(at.version(), /^morris 0\.0\.1,/);
	assert.match(at.npmLog(), /^ci .*--ignore-scripts/);

	at.release("0.9.0");
	at.git("tag", "v0.9.0");
	at.release("0.10.0");
	at.git("tag", "v0.10.0");
	at.release("0.11.0");
	at.git("tag", "v0.11.0");
	at.release("0.12.0-rc.1");
	at.git("tag", "v0.12.0-rc.1");
	at.git("tag", "x/refs/tags/v99.0.0");
	const second = at.install({ PATH: `${at.bin}:/usr/bin:/bin:${at.home}/.local/bin` });
	assert.match(second.stdout, /^installed: morris 0\.11\.0, Pi \S+, release v0\.11\.0$/m, second.stderr);
	assert.doesNotMatch(second.stdout, /PATH/);
	assert.match(at.version(), /^morris 0\.11\.0,/);
	assert.deepEqual(readdirSync(at.share), ["morris", "morris-playbook"]);
});

test("an install that fails leaves the morris that was there", { skip }, () => {
	const at = setup();
	at.install();
	at.release("0.0.2");
	writeFileSync(join(at.bin, "npm"), "#!/bin/sh\nexit 1\n");
	assert.notEqual(at.install().status, 0);
	writeFileSync(join(at.bin, "npm"), "#!/bin/sh\nexit 0\n"); // no Pi
	const { status, stderr } = at.install();
	assert.equal(status, 1);
	assert.match(stderr, /the new copy does not run/);
	assert.match(at.version(), /^morris 0\.0\.1,/);
	assert.deepEqual(readdirSync(at.share), ["morris", "morris-playbook"]);
});

test("the playbook is fetched where there is none, and updated or repaired with morris", { skip }, () => {
	const at = setup();
	const own = join(at.share, "morris-playbook");
	const first = at.install();
	assert.match(first.stdout, /^installed: the playbook, with its commands in /m, first.stderr);
	assert.match(first.stdout, /^ +Skipped: \/somewhere\/pb-y .*\nins/m);
	assert.ok(existsSync(join(own, "hooks/pi-gate.js")));
	writeFileSync(join(at.playbook, "commands/core/pb-new.md"), "");
	at.playbookGit("add", "commands");
	at.playbookGit("commit", "-qm", "two");
	at.playbookGit("tag", "v2.41.0");
	assert.match(at.install().stdout, /^installed: the playbook, release v2\.41\.0,/m);
	assert.ok(existsSync(join(own, "commands/core/pb-new.md")));
	spawnSync("git", ["-C", own, "rm", "-q", "--cached", "hooks/pi-gate.js"]);
	assert.match(at.install().stdout, /^installed: the playbook, /m, "one that is too old");
	renameSync(own, join(at.base, "gone"));
	assert.match(at.install().stdout, /^installed: the playbook, /m);
	assert.ok(existsSync(join(own, "hooks/pi-gate.js")));
});

test("a playbook from elsewhere is used as it is, and a broken one is told, not replaced", { skip }, () => {
	const at = setup();
	spawnSync(join(at.playbook, "scripts/install.sh"), ["--target", "agents"], { env: { ...process.env, HOME: at.home } });
	const stub = join(at.home, ".agents/skills/pb-x/SKILL.md");
	const before = readFileSync(stub, "utf8");
	const { status, stdout, stderr } = at.install();
	assert.equal(status, 0, stderr);
	assert.ok(stdout.includes(`using the playbook in ${at.playbook}\n`), stdout);
	rmSync(join(at.playbook, "commands/core/pb-x.md"));
	const broken = at.install();
	assert.equal(broken.status, 1);
	assert.match(broken.stderr, /point at files that are gone/);
	assert.equal(readFileSync(stub, "utf8"), before);
	assert.deepEqual(readdirSync(at.share), ["morris"]);
});

test("a clone of the owner's own in either place is left alone", { skip }, () => {
	for (const [name, from] of [["morris", "repo"], ["morris-playbook", "playbook"]]) {
		const at = setup();
		const place = join(at.share, name);
		mkdirSync(at.share, { recursive: true });
		spawnSync("git", ["clone", "-q", join(at.base, from), place]);
		writeFileSync(join(place, "work"), "mine");
		const { status, stderr } = at.install();
		assert.equal(status, 1);
		assert.match(stderr, /is there already and is not this script's .*: move it away first$/m);
		assert.equal(readFileSync(join(place, "work"), "utf8"), "mine");
	}
});

test("a home reached through a link still gets its playbook updated", { skip }, () => {
	const at = setup();
	symlinkSync(at.home, join(at.base, "link"));
	const env = { HOME: join(at.base, "link") };
	at.install(env);
	assert.match(at.install(env).stdout, /^installed: the playbook/m);
});

test("the old copy is back where the new one cannot be put, or the script is stopped there", { skip }, () => {
	for (const stop of ["exit 1", "kill -INT $PPID; sleep 0.2; exit 1"]) {
		const at = setup();
		at.install();
		at.release("0.0.2");
		writeFileSync(join(at.bin, "mv"), `#!/bin/sh\ncase "$1" in */morris.*/morris) ${stop} ;; esac\nexec /bin/mv "$@"\n`, { mode: 0o755 });
		assert.notEqual(at.install().status, 0);
		assert.match(at.version(), /^morris 0\.0\.1,/);
		assert.deepEqual(readdirSync(at.share), ["morris", "morris-playbook"]);
	}
});

test("a playbook that cannot be fetched leaves morris in place and names the next step", { skip }, () => {
	const at = setup();
	const { status, stderr } = at.install({ PLAYBOOK_REPO: `file://${at.base}/none` });
	assert.equal(status, 1);
	assert.match(stderr, /^morris: .*\/none could not be reached\. morris is in place: run the script again for the playbook$/m);
	assert.match(at.version(), /^morris 0\.0\.1,/);
	assert.equal(at.install().status, 0);
});

test("what is not this morris is left alone", { skip }, () => {
	for (const path of [".local/bin/morris", ".local/share/morris", ".local/share/morris-playbook"]) {
		const at = setup();
		mkdirSync(dirname(join(at.home, path)), { recursive: true });
		writeFileSync(join(at.home, path), "mine");
		const { status, stderr } = at.install();
		assert.equal(status, 1);
		assert.match(stderr, /is there already and is not .*(morris|playbook): move it away first$/m);
		assert.equal(readFileSync(join(at.home, path), "utf8"), "mine");
	}
});

test("a script that arrives in part does nothing, wherever it breaks off", { skip }, () => {
	const at = setup();
	const whole = readFileSync(SCRIPT, "utf8");
	for (let end = 0; end < whole.trimEnd().lastIndexOf("\n"); end += 97) at.install({}, whole.slice(0, end));
	assert.deepEqual(readdirSync(at.home), []);
});

test("a missing git or Node, or an old one, is told with the command for it", { skip }, () => {
	const at = setup();
	mkdirSync(join(at.base, "bin3"));
	writeFileSync(join(at.base, "bin3/git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	assert.match(at.install({ PATH: `${at.base}/bin3:${at.bin}:/usr/bin:/bin` }).stderr, /^morris: git does not run\. Install it: xcode-select --install$/m);
	writeFileSync(join(at.base, "old"), "#!/bin/sh\n[ \"$1\" = --version ] && echo v20.1.0\nexit 1\n");
	chmodSync(join(at.base, "old"), 0o755);
	mkdirSync(join(at.base, "bin2"));
	symlinkSync(join(at.base, "old"), join(at.base, "bin2/node"));
	assert.match(at.install({ PATH: `${at.base}/bin2:${at.bin}:/usr/bin:/bin` }).stderr, /^morris: Node v20\.1\.0 is too old, .*: brew install node$/m);
	assert.match(at.install({ PATH: "/usr/bin:/bin" }).stderr, /^morris: node is missing\. Install it: brew install node$/m);
	assert.equal(existsSync(at.share), false);
});
