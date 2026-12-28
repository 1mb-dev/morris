// Builds the sandbox-exec profile and the environment for a boxed process.
// Seatbelt applies the last matching rule, so order in profile() matters.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SYSTEM_READ = [
	"/usr", "/bin", "/sbin", "/System", "/Library", "/dev", "/opt/homebrew",
	"/Applications/Xcode.app", "/private/etc", "/private/var/db/dyld",
	"/private/var/db/timezone", "/private/var/select", "/private/var/run/resolv.conf",
];
// Service data and machine-wide keychains under the folders above.
const SYSTEM_DENY = ["/usr/local/var", "/opt/homebrew/var", "/Library/Keychains"];
const DEVICES = ["/dev/null", "/dev/zero", "/dev/tty", "/dev/ptmx"];
// User lookup, certificate checks and logging. Everything else stays closed: the clipboard,
// preferences and app launching are all reached through a service outside the box.
const SERVICES = [
	"com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership",
	"com.apple.trustd", "com.apple.trustd.agent",
	"com.apple.system.notification_center", "com.apple.system.logger", "com.apple.logd",
];
// make, git and cc in /usr/bin start the Xcode named here, which may be kept under another name.
const XCODE_LINK = "/private/var/db/xcode_select_link";
const XCODE_LINKS = [XCODE_LINK, "/private/var/select/developer_dir", "/Applications/Xcode.app/Contents/Developer"];
// What everyday git work writes. The rest of .git is closed, because git reads settings and
// hooks from there and would run them outside the box, on the owner's next command.
const GIT_DIRS = ["objects", "refs", "logs"];
const GIT_FILES = "(HEAD|index|index\\.stash\\.[0-9]+|next-index-[0-9]+|packed-refs|shallow|gc\\.(pid|log)|(ORIG|MERGE|FETCH|CHERRY_PICK|REVERT)_HEAD|(MERGE|SQUASH)_MSG|MERGE_(MODE|RR)|AUTO_MERGE|(COMMIT|TAG)_EDITMSG)(\\.(lock|new))?";
// What Pi itself writes in its folder. Settings, extensions and instructions stay closed:
// an agent that could edit them could drop the push gate from the next start.
// Pi takes a lock to read a file, so the locks are open.
const PI_FILES = "((auth|mcp-auth|models-store|settings|trust)\\.json\\.lock|mcp\\.log(\\.1)?)";
// Every project shares these, and Pi runs a stored key that starts with "!" as a command, before it
// loads the push gate or the check. So they open only for signing in, when no agent runs.
const SIGN_IN_FILES = "(auth|models-store)\\.json";

// The one spelling of a path. macOS keeps the user's files on a volume of their own, whose name
// realpath leaves in front: a project spelled that way would pass for a system folder.
const DATA = "/System/Volumes/Data";
export function realPath(path) {
	const full = realpathSync.native(path);
	const short = full.slice(DATA.length);
	return full.startsWith(DATA + sep) && existsSync(short) && statSync(short).ino === statSync(full).ino ? short : full;
}

// Only an app: a link to anything else must not open a folder of the owner's.
export function xcodeApps(links = XCODE_LINKS) {
	const dirs = links.filter((link) => existsSync(link)).map((link) => realPath(link));
	return [...new Set(dirs.map((dir) => dir.match(/^(.+\.app)\/Contents\/Developer$/)?.[1]).filter(Boolean))];
}

// The folder with git, make and python3 of the Xcode in use. Those in /usr/bin look it up at every
// call, which takes seconds in the box: it cannot write their cache. The Command Line Tools are quick
// to find, and the cc in their folder does not work without settings of its own.
export function xcodeBin(links = XCODE_LINKS) {
	const [app] = xcodeApps(links.filter((link) => existsSync(link)).slice(0, 1));
	const bin = app && join(app, "Contents/Developer/usr/bin");
	return bin && existsSync(bin) ? realPath(bin) : undefined;
}

const MORRIS = realPath(fileURLToPath(new URL("..", import.meta.url)));
// Stand-ins for system commands that do not work in the box. The agent can read them, not change them.
const SHIMS = join(MORRIS, "agent/bin");
// morris runs git outside the box, before it knows the project, so not by PATH: that may name a
// folder the agent can write to. The first that runs: one for another processor may be left over.
export const GIT = ["/opt/homebrew/bin/git", "/usr/local/bin/git"].find((file) => spawnSync(file, ["--version"]).status === 0) ?? "/usr/bin/git";
const PASS_ENV = ["TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME"];

const inside = (path, dir) => path === dir || path.startsWith(dir === sep ? sep : dir + sep);

function ancestors(path) {
	const up = [];
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		up.push(dir);
		if (dir === dirname(dir)) return up;
	}
}

function quote(path) {
	if (/[\p{Cc}"\\]/u.test(path)) throw new Error(`cannot box a path with quotes, backslashes or control characters: ${JSON.stringify(path)}`);
	return `"${path}"`;
}
const literal = (path) => path.replace(/[.*+?^${}()|[\]]/g, "\\$&");
const rules = (kind, paths) => paths.map((path) => `(${kind} ${quote(path)})`).join(" ");

// Without the owner's file monitor: git would find that program by PATH too.
export function git(cwd, ...args) {
	try {
		return execFileSync(GIT, ["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
	} catch {
		return "";
	}
}

// Empty outside git. A repo that this git cannot read, but the owner's own might, is no plain
// folder: its hooks would be left open.
function topLevel(dir) {
	const { status, stdout, stderr } = spawnSync(GIT, ["-c", "safe.bareRepository=explicit", "-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
	if (status === 0) return stdout.trimEnd();
	const repo = [dir, ...ancestors(dir)].find((up) => existsSync(join(up, ".git")));
	if (repo) throw new Error(`${GIT} cannot read ${repo}: ${stderr.trim()}`);
	const bare = spawnSync(GIT, ["-c", "safe.bareRepository=all", "-C", dir, "rev-parse", "--git-dir"]).status === 0;
	if (bare) throw new Error(`${dir} is in a bare git repo, where the agent could change hooks and settings: start from a checkout`);
	return "";
}

// A program planted there would run on the owner's next command, before any code of morris.
// The folder need not exist yet, and a link on the way to it can be replaced.
function checkPath(project, state) {
	const leadsInto = (dir, own) => [dir, ...ancestors(dir)].some((up) => existsSync(up) && inside(realPath(up), own));
	const open = [project, join(state.root, "projects")];
	const entry = process.env.PATH.split(delimiter).find((dir) => !isAbsolute(dir) || open.some((own) => leadsInto(dir, own)));
	if (entry !== undefined) throw new Error(`your PATH has "${entry}", where the agent could put a program that you would run${isAbsolute(entry) ? "" : ", since it follows the current folder"}: take it out, then start morris`);
}

// Settings the owner's shell and tools read, where they or the folders they are in link to the
// project. Two levels down, which is where they are kept.
function checkHome(project, home) {
	const list = (dir) => {
		try {
			return readdirSync(dir, { withFileTypes: true }).map((entry) => ({ path: join(dir, entry.name), link: entry.isSymbolicLink() }));
		} catch {
			return [];
		}
	};
	const top = [...list(home).filter(({ path }) => basename(path).startsWith(".")), ...list(join(home, ".config"))];
	const links = top.flatMap(({ path }) => list(path)).filter(({ link }) => link);
	const own = [...top, ...links].find(({ path }) => existsSync(path) && inside(realPath(path), project));
	if (own) throw new Error(`${own.path} is in, or links into, ${project}, so the agent could change your own settings: work on it without morris`);
}

// The terminal morris was started from, if any.
function terminal() {
	const { status, stdout } = spawnSync("/usr/bin/tty", { encoding: "utf8", stdio: ["inherit", "pipe", "ignore"] });
	return status === 0 ? [stdout.trim()] : [];
}

// The sign-in and setup are shared. The agent's home, temp files and saved sessions are kept
// per project. The few files Pi writes beside the sign-in stay common to all of them.
export function stateDirs(root = process.env.MORRIS_DIR || join(homedir(), ".morris"), project = "") {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const real = realPath(root);
	const own = join(real, "projects", createHash("sha256").update(project).digest("hex").slice(0, 12));
	const dirs = {
		root: real, agent: join(real, "agent"), canary: join(real, "canary"),
		home: join(own, "home"), tmp: join(own, "tmp"), sessions: join(own, "sessions"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dirs;
}

// The project is the git top level, or the folder itself outside git. `trusted` folders hold
// code that morris runs or relies on, so the agent must not be able to edit them.
export function findProject(cwd, state, trusted = []) {
	const real = realPath(cwd);
	const project = realPath(topLevel(real) || real);
	if (!inside(real, project)) throw new Error(`git places ${real} in ${project}, which does not contain it: check its git settings`);
	const home = realPath(homedir());
	if (inside(home, project) || inside("/private/tmp", project) || inside(state.root, project) || inside(project, state.root)) {
		throw new Error(`${project} is too wide to open to the model: start from a project folder`);
	}
	checkHome(project, home);
	const node = realPath(process.execPath);
	if (inside(node, project) || inside(node, state.root)) throw new Error(`morris is running on ${node}, inside the project or ${state.root}: start it with another node`);
	const relied = [MORRIS, realPath(GIT), ...trusted].find((dir) => inside(dir, project) || inside(project, dir) || inside(dir, state.root));
	if (relied && inside(relied, state.root)) throw new Error(`${relied} is inside ${state.root}, which is for what morris and the agent write: move it out`);
	if (relied) throw new Error(`${project} overlaps ${relied}, which morris relies on: work on it without morris`);
	const gitDir = git(project, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (gitDir && realPath(gitDir) !== join(project, ".git")) {
		throw new Error(`${project} keeps its git data in ${gitDir}, not in its own .git folder: use the main checkout, or a new clone`);
	}
	const include = gitDir && ["--local", "--worktree"].map((scope) => git(project, "config", scope, "--no-includes", "--name-only", "--get-regexp", "^include(if\\..*)?\\.path$")).find(Boolean);
	if (include) throw new Error(`the git settings of ${project} include another file (${include.split("\n")[0]}), which may be open to the agent: move its settings into .git/config`);
	const origins = git(project, "config", "--list", "--show-origin", "--name-only", "-z").split("\0").filter((_, i) => i % 2 === 0);
	const settings = origins.filter((from) => from.startsWith("file:")).map((from) => resolve(project, from.slice(5))).find((file) => inside(realPath(file), project) && !inside(realPath(file), join(project, ".git")));
	if (settings) throw new Error(`git reads your settings from ${settings}, which the agent could change: work on ${project} without morris`);
	// A rule on a missing folder guards one spelling of its name, and macOS accepts several.
	const hooks = git(project, "config", "core.hooksPath") && git(project, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
	if (hooks && !existsSync(hooks)) {
		throw new Error(`git runs hooks from ${hooks}, which does not exist, so the agent could plant it. Create it first: mkdir -p '${hooks}'`);
	}
	checkPath(project, state);
	return project;
}

const PI = "@earendil-works/pi-coding-agent";
const AGAIN = "install morris again, or in a clone of it run npm ci --ignore-scripts";

// morris's own copy, in the version it was tried with, and never another one from PATH. `modules`
// holds what Pi loads, beside it.
export function findPi(from = MORRIS) {
	const wanted = JSON.parse(readFileSync(join(MORRIS, "package.json"), "utf8")).dependencies[PI];
	const found = [from, ...ancestors(from)].map((dir) => join(dir, "node_modules", PI)).find((dir) => existsSync(join(dir, "package.json")));
	if (!found) throw new Error(`Pi ${wanted}, which comes with morris, is missing from ${from}: ${AGAIN}`);
	const root = realPath(found);
	const { version, bin } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (version !== wanted) throw new Error(`${root} is Pi ${version}, and morris needs ${wanted}: ${AGAIN}`);
	return { cli: join(root, bin.pi), root, modules: dirname(dirname(root)), version };
}

// Tracked files only: a playbook clone also holds private, ignored notes.
export function trackedFiles(repo) {
	const files = git(repo, "ls-files", "-z").split("\0").filter(Boolean).map((file) => join(repo, file));
	if (files.length === 0) throw new Error(`no tracked files in ${repo}`);
	// A tracked symlink can point anywhere, so only files that are where they claim to be count.
	return files.filter((file) => existsSync(file) && realPath(file) === file);
}

export function profile({ project, state, pi, readDirs = [], readFiles = [], signIn = false }) {
	const writable = [project, state.home, state.tmp, state.sessions];
	const dirs = [...SYSTEM_READ, ...xcodeApps(), pi.modules, join(MORRIS, "agent"), state.agent, ...readDirs, ...writable];
	const files = [realPath(process.execPath), XCODE_LINK, ...readFiles];
	const parents = [...new Set([...dirs, ...files].flatMap(ancestors))];
	const gitDir = join(project, ".git");
	const hooks = git(project, "rev-parse", "--path-format=absolute", "--git-path", "hooks") || join(gitDir, "hooks");
	const hookDirs = [...new Set([hooks, existsSync(hooks) ? realPath(hooks) : hooks])];
	const hookParents = [...new Set(hookDirs.flatMap(ancestors))].filter((dir) => dir !== project && inside(dir, project));
	const tty = terminal();
	return `(version 1)
(allow default)
(deny file-read* file-write*)
(allow file-read-metadata ${rules("literal", [...parents, "/tmp", "/var", "/etc"])})
(allow file-read* (literal "/") ${rules("subpath", dirs)} ${rules("literal", files)})
(deny file-read* ${rules("subpath", SYSTEM_DENY)} (regex #"^/dev/ttys"))
(allow file-write* ${rules("subpath", writable)} ${rules("literal", DEVICES)} (subpath "/dev/fd") (regex #"^${literal(state.agent)}/${PI_FILES}$")${signIn ? ` (regex #"^${literal(state.agent)}/${SIGN_IN_FILES}$")` : ""})
${tty.length ? `(allow file-read* file-write* ${rules("literal", tty)})` : ""}
; .git is closed at any depth, and so is HEAD, which marks a bare repo: git status looks into
; submodules and subfolders and obeys the settings it finds there
; a moved folder would leave the rules below behind
(deny file-write-unlink ${rules("literal", writable)})
${hookParents.length ? `(deny file-write-unlink ${rules("literal", hookParents)})` : ""}
(deny file-write* (regex #"/\\.[gG][iI][tT](/|$)") (regex #"/[hH][eE][aA][dD]$") ${rules("subpath", hookDirs)})
(allow file-write* ${rules("subpath", GIT_DIRS.map((dir) => join(gitDir, dir)))} (regex #"^${literal(gitDir)}/${GIT_FILES}$"))
; nor can a repo be built in the open parts and moved out
(deny file-write* (regex #"^${literal(gitDir)}/.+/(\\.[gG][iI][tT]|[hH][eE][aA][dD])(/|$)"))
(allow file-write* (literal ${quote(join(gitDir, "logs/HEAD"))}))
(deny file-write-unlink ${rules("literal", GIT_DIRS.map((dir) => join(gitDir, dir)))})
; typing into the owner's terminal would run after morris exits
(deny file-ioctl (ioctl-command TIOCSTI))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny mach-lookup)
(allow mach-lookup ${rules("global-name", SERVICES)})
(deny appleevent-send)
(deny job-creation)
(deny signal)
(allow signal (target same-sandbox))
; Ctrl+Z in Pi pauses morris too, which would otherwise hold the terminal. That signal only:
; SIGUSR1 would open a debugger in morris, outside the box
(allow signal (require-all (target pgrp) (signal-number SIGTSTP)))
(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder") ${rules("subpath", writable)})
`;
}

export function boxEnv({ project, state }) {
	// PATH would fall apart there, and offer folders that the agent can write to.
	const nodeDir = dirname(process.execPath);
	const split = [[SHIMS, "morris", MORRIS], [nodeDir, "node", nodeDir]].find(([dir]) => dir.includes(delimiter));
	if (split) throw new Error(`${split[1]} cannot run from a folder with "${delimiter}" in its path: move ${split[2]}`);
	const env = Object.fromEntries(PASS_ENV.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
	// Resolved, since a link can lead into the project. The box can read programs in the system folders only.
	const path = process.env.PATH.split(delimiter).filter((dir) => dir.startsWith(sep) && existsSync(dir)).map((dir) => realPath(dir))
		.filter((dir) => !dir.includes(delimiter) && SYSTEM_READ.some((open) => inside(dir, open)) && ![project, state.root].some((own) => inside(dir, own)));
	const tools = [xcodeBin()].filter((dir) => dir && !dir.includes(delimiter) && ![project, state.root].some((own) => inside(dir, own)));
	Object.assign(env, {
		HOME: state.home,
		TMPDIR: state.tmp,
		SHELL: "/bin/bash",
		PATH: [...new Set([nodeDir, ...path])].flatMap((dir) => (dir === "/usr/bin" ? [...tools, SHIMS, dir] : [dir])).join(delimiter),
		PI_CODING_AGENT_DIR: state.agent,
		PI_CODING_AGENT_SESSION_DIR: state.sessions,
	});
	env.PI_SKIP_VERSION_CHECK = "1"; // its advice, "pi update", would not reach the copy morris runs
	// The box cannot read ~/.gitconfig, and a commit needs an identity.
	const identity = ["user.name", "user.email"].map((key) => [key, git(project, "config", key)]).filter(([, value]) => value);
	identity.forEach(([key, value], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value }));
	if (identity.length) env.GIT_CONFIG_COUNT = String(identity.length);
	return env;
}

// The box opens the node that runs morris, and not the npm beside it where that is in the home, as
// with nvm. A project's `npm test` could then never pass.
export function npmWorks(box) {
	return boxEnv(box).PATH.split(delimiter).map((dir) => join(dir, "npm")).filter((file) => existsSync(file))
		.some((file) => SYSTEM_READ.some((open) => inside(realPath(file), open)));
}

export const boxed = (text, command) => ["/usr/bin/sandbox-exec", ["-p", text, ...command]];
