# morris

morris skips a beat. The check doesn't.

morris is a coding agent for small jobs, to use beside your main agent: the [Pi coding agent](https://github.com/earendil-works/pi) working by an [engineering playbook](https://github.com/vnykmshr/playbook), boxed to one project. When the agent has changed something, your project's own check, such as `npm test`, runs before the agent finishes. A failure goes back to the agent once. If it still fails, you are told it is not done. If no check is found, morris says so at the start.

Every start begins with an escape that has to fail: morris tries to reach files outside the project, and if one attempt gets out, the agent does not start. Below, morris is the program, and the agent is the model at work in it.

Good for a bug you can reproduce, a missing test, a small flag or script, a question about a repo you don't know. Not for long jobs, or for code you can't send to a model provider. macOS only.

## Install

Needs git and Node 22.19 or later. For a project checked with `npm test`, use Node from Homebrew: the box can't read the npm that nvm keeps in your home folder. You also need an API key from a model provider, which bills you. DeepSeek is the default.

```sh
curl -fsSL https://raw.githubusercontent.com/1mb-dev/morris/main/install.sh -o morris-install.sh && sh morris-install.sh
```

The [script](install.sh) installs morris and, if you have none, the playbook: a set of working rules, plus commands named `pb-*` for jobs such as planning, debugging and review. Run it again to update. An update replaces both folders whole, so keep no changes of your own in them.

- morris goes in `~/.local/share/morris`, with a link in `~/.local/bin`. If that is not on your `PATH`, the script says so.
- Pi 1.11.0 comes with morris. A Pi you already have keeps its own version and settings.
- The playbook goes in `~/.local/share/morris-playbook`, and its commands in `~/.agents/skills`. Pi, Codex and some other tools read that folder, so the commands show up there too.
- A playbook you installed yourself from another folder is used as it is, and never updated by the script. It must be v2.40.0 or later.

Give morris a key of its own, with a low spending limit if your provider has one. The agent can read it and the network is open, so be ready to revoke it. Then, from a project folder:

```sh
morris auth login deepseek --api-key   # asks for an API key, which the provider bills
morris check                           # says what is missing, and which check it found
```

DeepSeek is the default. For another provider, sign in to that one and create `~/.morris/settings.json` with `{"defaultProvider": "<provider>", "defaultModel": "<model>"}`. The `settings.json` in `~/.morris/agent` is not the one: it is rewritten at every start.

Sign in with `morris auth`, not `/login`. The agent can read the sign-in but not change it, so signing in happens in your shell, outside a talk with morris. For the same reason an account sign-in, the kind without a key, runs out and has to be repeated.

## Use

A first job. Commit or stash what you have, so that every change you find afterwards is the agent's. Run `morris` in the project and type the job: "`parse('')` throws, it should return an empty list; add a test". Read the verdict, then the diff, then `git log`, in case the agent committed. Leave with Ctrl+D on an empty line, or `/quit`.

```sh
morris                 # test the box and the playbook, then talk
morris -c              # go on with the last session here
morris --print "job"   # one job, no questions: the answer on stdout, the verdict on stderr
morris check           # only those tests, and what is missing
```

When a script runs `--print`, anything on stdin goes with the job. If stdin is open and nothing arrives within 5 seconds, the job does not start. With nothing to give, add `</dev/null`. Save slow output to a file first.

The check is `npm test`, or a Makefile's `check` or `test`. To choose another: `git config morris.check '<command>'`.

Other arguments go to Pi, except those that would turn off the check, the playbook or the push gate. The push gate asks before any push or publish that it recognises.

When you leave a talk, Pi prints a resume line of its own. It does not start, since it would run without the box: use `morris -c`.

A project's own Pi settings, extensions and skills are never loaded. Pi may say the project is not trusted and suggest `/trust`: ignore it. Saving a choice there closes Pi.

## What the verdict means

With `--print`, the verdict for each message is the last line on stderr that starts with `morris: checked:`, `morris: not done:` or `morris: not checked:`. A pass looks like ``morris: checked: `npm test` passed (4 s)``. Go by the line, not the exit status.

| Line | Meaning | Exit |
|---|---|---|
| `checked:` | Your check ran and passed. It says so if the check itself is new or changed | 0, or 1 if the run broke off later |
| `not done:` | The check failed or could not run, or the reply was cut off | 1 |
| `not checked:` | Nothing backs the answer: no check, no change that git sees (normal for a question), a check that was stopped, files that may have changed after it passed, or a run that did not finish | 0 or 1 |
| none | The job did not start or broke off, and nothing was checked. Look on stderr for the reason | any |

The check itself is the `morris.check` command or, without one, the `test` script or the Makefile target. `checked:` does not see changes to anything the check calls, or to the tests. The agent can edit both, so look for such changes in the diff. In a talk, `not checked:` is shown only when the check was stopped or files changed after it passed.

## The box

The box is macOS's own `sandbox-exec`. The project is the git repository you start in or, outside git, the folder itself. The agent can change files there, apart from the closed parts of `.git` below. It can also change files in its own home, temp and session folders, and a log and lock files in morris's Pi folder. It can read all of those. It can also read the system and Homebrew folders, the Xcode in use, Pi, the playbook, and morris's own agent files and Pi folder, sign-in included. Your other files are closed to it, SSH keys and the rest of your home folder included.

Your project's check runs in the box too, and has 5 minutes. It does not see:

- tools that live in your home folder, as with rustup and pyenv
- services behind a Unix socket, such as Docker
- your shell's variables, apart from a few such as `TERM` and `LANG`

`morris check` names the check without running it.

At every start morris plants test files outside the project and tries to reach them through Pi's own tools, a symlink, a socket and a child process. Every attempt has to succeed without the box and fail inside it, or Pi does not start.

morris also refuses to start where the agent could plant something that you would run later, and the message names the cause. These are refused:

- your home folder, or a folder that contains it
- the folders of morris, Pi, the playbook, git or Node, or one that contains them
- a bare repo, or one whose git data is not in its own `.git`, such as a linked worktree or a submodule
- a repo whose settings include another file
- a dotfiles repo that your home or global git settings lead into
- a repo where the hooks folder you set does not exist
- a `PATH` with a relative entry or a folder in the project, such as `node_modules/.bin`

What the box does not stop:

- What Pi reads goes to the model's provider, and search queries go to Exa. The project's own secrets are inside the box, and so is Pi's sign-in: give morris a key of its own that you can revoke.
- The network is open, local ports included, so a command can send what it has read.
- The agent writes to your terminal, so its output can set the window title or, in some terminals, the clipboard. It cannot type into it.
- Files in the project are the agent's to change, so read the diff before you run them. That goes for scripts that your git hooks or shell startup files call or link to. Git hooks and settings are closed to it, except those of a bare repo kept inside the project, such as a test fixture.
- A hard link already in the project that points at an outside file can be read and written.
- `sandbox-exec` is marked deprecated by Apple. The escape test at every start is what says it still works on your system.

What does not work inside: `git init`, `git clone`, `git rebase`, `git remote add`, `git push -u`, and commits in a submodule. They write to closed parts of `.git`. Tests that create repos fail there, and so does writing a file named `HEAD`.

A push with your own SSH key, or with a login from your keychain, fails too, even when you said yes to it: the box can't reach either. Push from your own shell.

## What it keeps

morris keeps its own Pi folder, sign-in included, in `~/.morris` and leaves `~/.pi` alone. Sessions, caches and temp files are kept per project, closed to the others. The sign-in, the model list and the search log are shared. The agent can read the first two but not change them. Web search goes to Exa's keyless endpoint.

To remove morris, delete `~/.local/share/morris`, `~/.local/bin/morris` and `~/.morris`. If the script installed the playbook, run `~/.local/share/morris-playbook/scripts/uninstall.sh` and delete that folder too.

## What carries the playbook

A few of the playbook's rules are enforced in code. The rest are instructions, which a model can miss.

- Its rules are distilled in [`agent/AGENTS.md`](agent/AGENTS.md) and loaded in every session. That file also sets how morris talks; [`docs/voice.md`](docs/voice.md) is the long version, for anyone changing it. Your own `~/.morris/AGENTS.md` replaces the whole file.
- Its commands are skills. The agent opens `pb-start` and `pb-review` on any job that changes more than a line or two, and others when the job calls for them. To start one yourself, type `/skill:pb-review` in a talk.
- Done is shown. When the agent has changed something, morris runs the project's check before the agent may finish, and hands a failure back once. Esc stops the check. This keeps an honest agent honest. It does not stop one that sets out to fake a pass.
- A pipe does not hide a failure, in the plain cases. In the agent's shell `npm test | tail` fails when the tests do. That holds only where every pipe in the command goes straight into `tail`, `tee` or `cat`. Any other command, such as `npm test | grep fail`, is left as it is, and a failure can still hide in it.
- A review by someone else. `fresh_review` starts a second agent on a copy of the change. It is not given the conversation, `todos/`, git history or installed packages. It runs in the same box, with the push gate and the first one's file and shell tools, so it could still find and change the project itself. Each review costs a run of its own. It ends, between model calls, once that cost passes $0.30, or the limit you set with `git config morris.reviewLimit`. The agent then gets what the reviewer had saved. A model without prices in Pi has no spending limit, only 20 minutes. After two reviews the agent has to come back to you before it can start another.
- Start clean. Uncommitted changes draw a warning at the start, unless they are what a resumed session left behind.
- Ask before it leaves the machine. The playbook's push gate asks about any push or publish that it recognises in a bash command. It misses others, such as `curl -d`. With `--print` there is no one to ask, so the command is blocked and a `blocked:` line says so.
- A `pb-forge` job keeps its record. `pb-forge` takes one piece of work from idea to release. If the agent opened it and did work but left no record in `todos/forge/`, the agent is sent back once to write one. When something is built, you are told if either of its two review steps, `pb-review` and `pb-preflight`, was never opened in the session, and how to open it.

## Licence

MIT. Pi is MIT too, by its own authors.
