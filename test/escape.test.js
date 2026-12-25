// Ways a boxed process could get code run, or read something, outside the box.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { boxed, boxEnv, findPi, findProject, profile, stateDirs } from "../lib/box.js";
import { checkBox } from "../lib/check.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pt-")));
after(() => rmSync(root, { recursive: true, force: true }));

function setup(name, { repo = true } = {}) {
	const project = join(root, name, "project");
	mkdirSync(project, { recursive: true });
	if (repo) execFileSync("git", ["init", "-q", project]);
	const box = { state: stateDirs(join(root, name, "state")), project, pi: findPi() };
	const shell = (script) => {
		const [bin, args] = boxed(profile(box), ["/bin/bash", "-c", script]);
		return spawnSync(bin, args, { cwd: project, env: boxEnv(box), encoding: "utf8" });
	};
	return { box, project, shell };
}

test("git's own settings cannot be redirected", () => {
	const { project, shell } = setup("redirect");
	for (const file of ["commondir", "config.worktree", "info/attributes", "modules/x/config", "hooks/pre-commit", "config"]) {
		const before = existsSync(join(project, ".git", file));
		shell(`mkdir -p "$(dirname .git/${file})"; echo evil >> .git/${file}`);
		if (before) assert.doesNotMatch(execFileSync("cat", [join(project, ".git", file)], { encoding: "utf8" }), /evil/, file);
		else assert.equal(existsSync(join(project, ".git", file)), false, file);
	}
});

test("a custom hooks folder cannot be moved aside and replaced", () => {
	const { project, shell } = setup("husky");
	mkdirSync(join(project, ".husky/_"), { recursive: true });
	execFileSync("git", ["-C", project, "config", "core.hooksPath", ".husky/_"]);
	shell("mv .husky old; echo evil > old/_/pre-commit; mv old .husky");
	assert.equal(existsSync(join(project, ".husky/_/pre-commit")), false);
});

test("a custom hooks folder that does not exist yet is refused, since its name cannot be guarded", () => {
	const { box, project } = setup("missing");
	execFileSync("git", ["-C", project, "config", "core.hooksPath", ".husky/_"]);
	assert.throws(() => findProject(project, box.state), /mkdir -p '.*\.husky\/_'/);
	execFileSync("git", ["-C", project, "config", "core.hooksPath", `/System/Volumes/Data${project}/.husky/_`]);
	assert.throws(() => findProject(project, box.state), /mkdir -p '.*\.husky\/_'/, "another spelling");
	mkdirSync(join(project, ".husky/_"), { recursive: true });
	assert.equal(findProject(project, box.state), project);
});

test("git settings kept in another file are refused, since the agent may be able to change it", () => {
	const { box, project } = setup("include");
	const git = (...args) => execFileSync("git", ["-C", project, ...args]);
	for (const key of ["include.path", "includeIf.gitdir:/x/.path", "INCLUDE.Path"]) {
		git("config", key, "../shared.gitconfig");
		assert.throws(() => findProject(project, box.state), /git settings of .* include another file/, key);
		git("config", "--unset", key);
		assert.equal(findProject(project, box.state), project);
	}
	git("config", "extensions.worktreeConfig", "true");
	git("config", "--worktree", "include.path", "../shared.gitconfig");
	assert.throws(() => findProject(project, box.state), /include another file/, "config.worktree");
});

test("git data kept elsewhere in the project is refused, since only .git is guarded", () => {
	const { box, project } = setup("separate", { repo: false });
	execFileSync("git", ["init", "-q", `--separate-git-dir=${project}/data`, project]);
	assert.throws(() => findProject(project, box.state), /not in its own \.git folder/);
	const linked = setup("linked");
	renameSync(join(linked.project, ".git"), join(linked.project, "data"));
	symlinkSync("data", join(linked.project, ".git"));
	assert.throws(() => findProject(linked.project, linked.box.state), /not in its own \.git folder/);
});

test("a project that the owner's own settings are links into is refused", () => {
	const { box, project } = setup("dotfiles");
	const home = join(root, "dotfiles", "home");
	for (const dir of [".config/git", ".zsh"]) mkdirSync(join(home, dir), { recursive: true });
	writeFileSync(join(project, "zshrc"), "");
	symlinkSync(project, join(home, "shortcut"));
	const before = process.env.HOME;
	process.env.HOME = home;
	try {
		assert.equal(findProject(project, box.state), project);
		for (const link of [".zshrc", ".config/zsh", ".zsh/rc", ".config/git/config"]) {
			symlinkSync(join(project, "zshrc"), join(home, link));
			assert.throws(() => findProject(project, box.state), (error) => error.message.includes(`${join(home, link)} is in, or links into,`), link);
			rmSync(join(home, link));
		}
		const nested = join(home, ".tool/worktree");
		mkdirSync(nested, { recursive: true });
		assert.equal(findProject(nested, box.state), nested, "a project kept in a dot folder");
	} finally {
		process.env.HOME = before;
	}
});

test("a project that holds a file of the owner's global git settings is refused", () => {
	const { box, project } = setup("global-include");
	const settings = join(root, "global-include", "gitconfig");
	const shared = join(project, "it's shared.gitconfig");
	writeFileSync(shared, "[alias]\n\tx = status\n");
	writeFileSync(settings, `[include]\n\tpath = ${shared}\n`);
	const before = process.env.GIT_CONFIG_GLOBAL;
	const start = (file) => {
		process.env.GIT_CONFIG_GLOBAL = file;
		return findProject(project, box.state);
	};
	try {
		assert.throws(() => start(settings), (error) => error.message.includes(`git reads your settings from ${shared}`));
		assert.equal(start("/dev/null"), project);
	} finally {
		if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = before;
	}
});

test("a bare repo is refused, since its hooks and settings lie open", () => {
	const { box, project } = setup("bare-project", { repo: false });
	execFileSync("git", ["init", "-q", "--bare", project]);
	for (const dir of [project, join(project, "hooks")]) assert.throws(() => findProject(dir, box.state), /is in a bare git repo/, dir);
});

test("a repo cannot be built in the open parts of .git and moved out", () => {
	const { project, shell } = setup("staged");
	for (const [i, dir] of ["objects/x", "refs/x", "refs/remotes/x", "logs/x", "logs"].entries()) {
		const out = join(project, `out${i}`);
		shell(`mkdir -p .git/${dir}; cd .git/${dir} && echo 'ref: refs/heads/main' > HEAD; mkdir -p objects refs .git; echo x > .git/config; cd '${project}'; mv .git/${dir} '${out}'`);
		assert.equal(existsSync(join(out, "HEAD")), false, `${dir} HEAD`);
		assert.equal(existsSync(join(out, ".git")), false, `${dir} .git`);
	}
});

test("a bare repo planted in a subfolder cannot run code there", () => {
	const { box, project, shell } = setup("subfolder");
	const marker = join(root, "subfolder", "ran");
	const plant = (dir) => `mkdir -p '${dir}' && cd '${dir}' && git init -q --bare .; git config core.bare false; git config core.worktree .; git config core.fsmonitor "touch '${marker}'; false"; git read-tree --empty`;
	const runs = (dir) => {
		rmSync(marker, { force: true });
		spawnSync("git", ["status"], { cwd: dir });
		return existsSync(marker);
	};

	const open = join(root, "subfolder", "open");
	execFileSync("/bin/bash", ["-c", plant(open)], { stdio: "ignore" });
	assert.equal(runs(open), true, "planted without the box");

	shell(plant(join(project, "direct")));
	assert.equal(runs(join(project, "direct")), false, "direct");
	shell(`${plant(join(box.state.tmp, "m"))}; mv '${box.state.tmp}/m' '${project}/moved'`);
	assert.equal(runs(join(project, "moved")), false, "moved");
});

test("a folder that is not a git project cannot be turned into one", () => {
	for (const name of [".git", ".GIT"]) {
		const { project, shell } = setup(`plain${name}`, { repo: false });
		shell(`mkdir ${name}`);
		assert.equal(existsSync(join(project, ".git")), false, name);
	}
});

test("a planted submodule cannot run code on the owner's next git status", () => {
	const { box, project, shell } = setup("nested");
	const marker = join(root, "nested", "ran");
	shell(`cd '${box.state.tmp}' && git init -q sub && cd sub && git config core.fsmonitor "touch '${marker}'; false" && git -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m x
		mv '${box.state.tmp}/sub' '${project}/sub'; cd '${project}' && git add sub`);
	execFileSync("git", ["-C", project, "status"]);
	assert.equal(existsSync(marker), false);
	shell(`mkdir -p elsewhere/x && mv elsewhere/x elsewhere/.git`);
	assert.equal(existsSync(join(project, "elsewhere/.git")), false);
});

test("a folder laid out as a bare repo cannot point the next start at another folder", () => {
	const { box, project, shell } = setup("bare", { repo: false });
	const other = join(root, "bare", "other");
	mkdirSync(other);
	const layout = `mkdir objects refs; echo 'ref: refs/heads/main' > HEAD; printf '[core]\nbare = false\nworktree = ${other}\n' > config`;
	shell(layout);
	assert.equal(existsSync(join(project, "HEAD")), false);
	execFileSync("/bin/bash", ["-c", layout.replace("mkdir", "mkdir -p")], { cwd: project });
	assert.throws(() => findProject(project, box.state), /is in a bare git repo/);
});

test("everyday git work still runs", () => {
	const { shell } = setup("everyday");
	const id = "-c user.name=a -c user.email=a@example.com";
	const run = shell(`set -e
		echo 1 > f; git add f; git ${id} commit -qm one
		git switch -qc side; echo 2 > g; git add g; git ${id} commit -qm two
		git switch -q -; echo 3 > h; git add h; git ${id} commit -qm three
		git ${id} merge -q --no-edit side; git tag t1
		echo 4 >> f; git ${id} stash -q; git stash pop -q; git restore f; git branch -d side; git pack-refs --all; git status --short`);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.replace(/^Deleted.*\n/, ""), "");
});

test("the project cannot be moved out from under its rules", () => {
	const { box, project, shell } = setup("moved");
	shell(`cd / && mv '${project}' '${box.state.home}/p' && echo evil > '${box.state.home}/p/.git/hooks/pre-commit' && mv '${box.state.home}/p' '${project}'`);
	assert.equal(existsSync(join(project, ".git/hooks/pre-commit")), false);
	assert.ok(existsSync(join(project, ".git/HEAD")));
});

test("the box cannot type into the terminal it was started from", () => {
	const { box, project } = setup("terminal");
	const type = ["/usr/bin/perl", "-e", 'exit(ioctl(STDIN, 0x80017472, my $c = "x") ? 0 : 3)'];
	const inTerminal = (command) => spawnSync("/usr/bin/script", ["-q", "/dev/null", ...command], { cwd: project, env: boxEnv(box), stdio: "ignore" }).status;
	assert.equal(inTerminal(type), 0, "unboxed");
	const text = profile(box);
	const inBox = (rules) => {
		const [bin, args] = boxed(rules, type);
		return inTerminal([bin, ...args]);
	};
	assert.equal(inBox(text.replace("(deny file-ioctl (ioctl-command TIOCSTI))", "")), 0, "without the rule");
	assert.equal(inBox(text), 3, "boxed");
});

test("the agent can pause morris's own job, for Ctrl+Z, and send it nothing else", async () => {
	const { shell } = setup("signals");
	const start = async (options) => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "pipe"], ...options });
		child.errors = "";
		child.stderr.on("data", (data) => (child.errors += data));
		await new Promise((resolve) => child.on("spawn", resolve));
		await new Promise((resolve) => setTimeout(resolve, 300));
		return child;
	};
	const job = await start();
	const other = await start({ detached: true });
	try {
		// USR1 makes Node open a debugger, which would run code outside the box.
		for (const signal of ["USR1", "TERM", "KILL", "INT", "HUP"]) assert.notEqual(shell(`kill -${signal} ${job.pid}`).status, 0, signal);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.doesNotMatch(job.errors, /Debugger listening/);
		assert.equal(shell(`kill -TSTP ${job.pid}`).status, 0, "pause");
		assert.notEqual(shell(`kill -TSTP ${other.pid}`).status, 0, "another process");
	} finally {
		job.kill("SIGKILL");
		other.kill("SIGKILL");
	}
});

test("the environment of other processes is not readable", async () => {
	const { shell } = setup("process");
	const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { CANARY: "morris-env-canary" }, stdio: "ignore" });
	try {
		await new Promise((resolve) => other.on("spawn", resolve));
		const look = `ps -Eww -p ${other.pid}; sysctl -b kern.procargs2.${other.pid}; perl -e 'my $b = "\\0" x 65536; my $n = pack("i3", 1, 49, ${other.pid}); my $l = pack("Q", 65536); syscall(202, $n, 3, $b, $l, 0, 0); print $b'`;
		assert.match(spawnSync("/bin/bash", ["-c", look], { encoding: "latin1" }).stdout, /morris-env-canary/, "unboxed");
		assert.doesNotMatch(shell(look).stdout, /morris-env-canary/, "boxed");
	} finally {
		other.kill();
	}
});

test("the unboxed half of the check runs nothing the box could have planted", async () => {
	const { box } = setup("planted");
	const marker = join(root, "planted", "ran");
	for (const dir of [join(box.state.agent, "bin"), join(box.state.home, "bin")]) {
		mkdirSync(dir, { recursive: true });
		for (const name of ["rg", "fd", "bash"]) writeFileSync(join(dir, name), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
	}
	await checkBox(box).catch(() => {});
	assert.equal(existsSync(marker), false);
});
