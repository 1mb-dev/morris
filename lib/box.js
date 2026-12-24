// Builds the sandbox-exec profile and the environment for a boxed process.
// Seatbelt applies the last matching rule, so order in profile() matters.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

const SYSTEM_READ = [
	"/usr", "/bin", "/sbin", "/System", "/Library", "/dev", "/opt/homebrew",
	"/Applications/Xcode.app", "/private/etc", "/private/var/db/dyld",
	"/private/var/db/timezone", "/private/var/select", "/private/var/run/resolv.conf",
];
// Service data and machine-wide keychains under the folders above.
const SYSTEM_DENY = ["/usr/local/var", "/opt/homebrew/var", "/Library/Keychains"];
const DEVICES = ["/dev/null", "/dev/zero", "/dev/tty", "/dev/ptmx", "/dev/dtracehelper"];
// User lookup, certificate checks and logging. Everything else stays closed: the clipboard,
// preferences and app launching are all reached through a service outside the box.
const SERVICES = [
	"com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership",
	"com.apple.trustd", "com.apple.trustd.agent",
	"com.apple.system.notification_center", "com.apple.system.logger", "com.apple.logd",
];
// What everyday git work writes. The rest of .git is closed, because git reads settings and
// hooks from there and would run them outside the box, on the owner's next command.
const GIT_DIRS = ["objects", "refs", "logs"];
const GIT_FILES = "(HEAD|index|index\\.stash\\.[0-9]+|next-index-[0-9]+|packed-refs|shallow|gc\\.(pid|log)|(ORIG|MERGE|FETCH|CHERRY_PICK|REVERT)_HEAD|(MERGE|SQUASH)_MSG|MERGE_(MODE|RR)|AUTO_MERGE|(COMMIT|TAG)_EDITMSG)(\\.(lock|new))?";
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

function git(cwd, ...args) {
	try {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
	} catch {
		return "";
	}
}

// The terminal pitter was started from, if any.
function terminal() {
	const { status, stdout } = spawnSync("/usr/bin/tty", { encoding: "utf8", stdio: ["inherit", "pipe", "ignore"] });
	return status === 0 ? [stdout.trim()] : [];
}

export function stateDirs(root = process.env.PITTER_DIR || join(homedir(), ".pitter")) {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const real = realpathSync(root);
	const dirs = { root: real, agent: join(real, "agent"), home: join(real, "home"), tmp: join(real, "tmp"), canary: join(real, "canary") };
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dirs;
}

// The project is the git top level, or the folder itself outside git.
export function findProject(cwd, state) {
	const real = realpathSync(cwd);
	const project = realpathSync(git(real, "rev-parse", "--show-toplevel") || real);
	const home = realpathSync(homedir());
	if (inside(home, project) || inside(state.root, project) || inside(project, state.root)) {
		throw new Error(`${project} is too wide to open to the model: start from a project folder`);
	}
	const gitDir = git(project, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (gitDir && !inside(realpathSync(gitDir), project)) {
		throw new Error(`${project} keeps its git data in ${gitDir}, outside the box: use the main checkout`);
	}
	return project;
}

export function findPi(path = process.env.PATH) {
	for (const dir of path.split(delimiter)) {
		const bin = join(dir, "pi");
		try {
			accessSync(bin, constants.X_OK);
		} catch {
			continue;
		}
		const cli = realpathSync(bin);
		for (const root of ancestors(cli)) {
			const manifest = join(root, "package.json");
			if (!existsSync(manifest)) continue;
			const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
			if (name === "@earendil-works/pi-coding-agent") return { cli, root, version };
		}
	}
	throw new Error("Pi not found on PATH: npm install -g --ignore-scripts @earendil-works/pi-coding-agent");
}

// Tracked files only: a playbook clone also holds private, ignored notes.
export function trackedFiles(repo) {
	const files = git(repo, "ls-files", "-z").split("\0").filter(Boolean).map((file) => join(repo, file));
	if (files.length === 0) throw new Error(`no tracked files in ${repo}`);
	// A tracked symlink can point anywhere, so only files that are where they claim to be count.
	return files.filter((file) => existsSync(file) && realpathSync(file) === file);
}

export function profile({ project, state, pi, readDirs = [], readFiles = [] }) {
	const writable = [project, state.agent, state.home, state.tmp];
	const dirs = [...SYSTEM_READ, pi.root, ...readDirs, ...writable];
	const files = [realpathSync(process.execPath), ...readFiles];
	const parents = [...new Set([...dirs, ...files].flatMap(ancestors))];
	const gitDir = join(project, ".git");
	const hooks = git(project, "rev-parse", "--path-format=absolute", "--git-path", "hooks") || join(gitDir, "hooks");
	const tty = terminal();
	return `(version 1)
(allow default)
(deny file-read* file-write*)
(allow file-read-metadata ${rules("literal", [...parents, "/tmp", "/var", "/etc"])})
(allow file-read* (literal "/") ${rules("subpath", dirs)} ${rules("literal", files)})
(deny file-read* ${rules("subpath", SYSTEM_DENY)} (regex #"^/dev/ttys"))
(allow file-write* ${rules("subpath", writable)} ${rules("literal", DEVICES)} (subpath "/dev/fd"))
${tty.length ? `(allow file-read* file-write* ${rules("literal", tty)})` : ""}
; a moved folder would leave the rules below behind
(deny file-write-unlink ${rules("literal", writable)})
(deny file-write* (regex #"^${literal(project)}/\\.[gG][iI][tT](/|$)") (subpath ${quote(hooks)}))
(allow file-write* ${rules("subpath", GIT_DIRS.map((dir) => join(gitDir, dir)))} (regex #"^${literal(gitDir)}/${GIT_FILES}$"))
; typing into the owner's terminal would run after pitter exits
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
(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder") ${rules("subpath", writable)})
`;
}

export function boxEnv({ project, state }) {
	const home = realpathSync(homedir());
	const env = Object.fromEntries(PASS_ENV.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
	const path = process.env.PATH.split(delimiter).filter((dir) => dir.startsWith(sep) && !inside(dir, home));
	Object.assign(env, {
		HOME: state.home,
		TMPDIR: state.tmp,
		SHELL: "/bin/bash",
		PATH: [...new Set([dirname(process.execPath), ...path])].join(delimiter),
		PI_CODING_AGENT_DIR: state.agent,
	});
	// The box cannot read ~/.gitconfig, and a commit needs an identity.
	const identity = ["user.name", "user.email"].map((key) => [key, git(project, "config", key)]).filter(([, value]) => value);
	identity.forEach(([key, value], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value }));
	if (identity.length) env.GIT_CONFIG_COUNT = String(identity.length);
	return env;
}

export const boxed = (text, command) => ["/usr/bin/sandbox-exec", ["-p", text, ...command]];
