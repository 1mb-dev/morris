# morris

morris skips a beat. The check doesn't.

morris is a coding agent for small jobs beside your main one: the [Pi coding agent](https://github.com/earendil-works/pi) working by an [engineering playbook](https://github.com/vnykmshr/playbook), boxed to one project. When he has changed something, your project's own check runs before he finishes. If no check is found, you are told at the start. A failure goes back to him once. If it still fails, you are told it is not done.

Every start begins with a failed escape: the launcher tries to reach files outside the project, and if one attempt gets out, Pi does not start.

Good for a bug you can reproduce, a missing test, a small flag or script, a question about a repo you don't know. Not for long jobs, or for code you can't send to a model provider. macOS only for now, and not yet used on real work.

## Install

```sh
brew install 1mb-dev/tap/morris
git clone https://github.com/vnykmshr/playbook ~/playbook && ~/playbook/scripts/install.sh --target agents
```

Pi 1.11.0 comes with morris, and a Pi you already have is left alone. The playbook has to be v2.40.0 or later. Then, from a project folder:

```sh
morris auth login deepseek --api-key   # asks for an API key, which the provider bills
morris check                           # says what is missing, and which check it found
```

Give morris a key of its own, with a low spending limit if your provider has one. The agent can read it and the network is open, so be ready to revoke it.

DeepSeek is the default. For another provider, set `defaultProvider` and `defaultModel` in `~/.morris/settings.json`, and sign in to that one. Use `morris auth` for that, not `/login`: the agent can read the sign-in but not change it, so signing in happens outside a talk. For the same reason an account sign-in, the kind without a key, runs out and has to be repeated.

## Use

```sh
morris                 # check everything, then talk
morris -c              # go on with the last session here
morris --print "job"   # one job, no questions: the answer on stdout, the verdict on stderr.
                       # Anything that starts to arrive on stdin within 5 seconds goes with the job;
                       # save slower output to a file first. With nothing to give, add </dev/null
morris check           # only check
```

Other arguments go to Pi, except those that would turn off the check, the push gate or the playbook. To choose the check: `git config morris.check '<command>'`. Without that it is `npm test`, or a Makefile's `check` or `test`.

When you leave a talk, Pi prints a resume line of its own. It does not start, since it would run without the box: use `morris -c`.

## What the verdict means

With `--print`, the last `morris:` line on stderr for each message is the verdict. Go by the line, not the exit status.

| Line | Meaning | Exit |
|---|---|---|
| `checked:` | Your check ran and passed. It says so if the check itself is new or changed | 0, or 1 if the run broke off later |
| `not done:` | The check failed or could not run, or the reply was cut off | 1 |
| `not checked:` | Nothing backs the answer: no check, no change that git sees, or a run that did not finish | 0 or 1 |
| none | Nothing was checked | any |

The check itself is the `morris.check` command or, without one, the `test` script or the Makefile target. `checked:` does not see changes to what that calls, or to the tests: the agent can edit both, so look for them in the diff. In a talk, `not checked:` is shown only when the check was stopped or files changed after it passed.

## What carries the playbook

A few of the playbook's rules are enforced in code. The rest are instructions, which a model can miss.

- **Its rules**, distilled in [`agent/AGENTS.md`](agent/AGENTS.md) and loaded in every session, with a short version of the voice in [`docs/voice.md`](docs/voice.md). Your own `~/.morris/AGENTS.md` replaces both.
- **Its commands**, as skills the agent opens only when a job needs one.
- **Done is shown.** When the agent has changed something, morris runs the project's check before the agent may finish, and hands a failure back once. Esc stops the check. In the agent's shell `npm test | tail` fails when the tests do. That holds only where every pipe in the command goes straight into `tail`, `tee` or `cat`: any other, such as `npm test | grep fail`, is left as it is, so there a failure can still hide. This keeps an honest agent honest; it does not stop one that sets out to fake a pass.
- **A review by someone else.** `fresh_review` starts a second agent on a copy of the change. It is not given the conversation, `todos/`, git history or installed packages. It runs in the same box, with the push gate and the tools the first one has, so it could still find and change the project itself. Each review costs a run of its own and ends, between model calls, once that passes $0.30, or what you set with `git config morris.reviewLimit`; the agent then gets what it had saved. A model without prices in Pi has no spending limit, only 20 minutes. After two reviews the agent has to come back to you before it can start another.
- **Start clean.** Uncommitted changes draw a warning at the start, unless they are what a resumed session left behind.
- **Ask before it leaves the machine.** The playbook's push gate asks about the pushes and publishes it recognises in bash commands. It misses others, such as `curl -d`. With `--print` there is no one to ask, so the command is blocked and a `blocked:` line says so.
- **A forge arc keeps its record.** When the agent opened `pb-forge`, did work and left no record in `todos/forge/`, it is sent back once to write it. Once something is built, you are told if `pb-review` or `pb-preflight` was never opened in the session, and how to open it.

## What it keeps

morris keeps its own Pi folder, sign-in included, in `~/.morris` and leaves `~/.pi` alone. Sessions, caches and temp files are kept per project, closed to the others; the sign-in, the model list and the search log are shared, and the agent can read the first two but not change them. Web search goes to Exa's keyless endpoint.

## The box

At every start morris plants test files outside the project and tries to reach them through Pi's own tools, a symlink, a socket and a child process. Every attempt has to succeed without the box and fail inside it, or Pi does not start.

morris also refuses to start where the agent could plant something that you would run later: in a bare repo, in a repo whose settings include another file or whose git data is not in its own `.git`, in a dotfiles repo that your home or global git settings lead into, when the hooks folder you set does not exist, or when your `PATH` has a relative entry or a folder in the project, such as `node_modules/.bin`.

What the box does not do:

- What Pi reads goes to the model's provider, and search queries go to Exa. The project's own secrets are inside the box, and so is Pi's sign-in: give morris a key of its own that you can revoke.
- The network is open, local ports included, so a command can send what it has read.
- The agent writes to your terminal, so its output can set the window title or, in some terminals, the clipboard. It cannot type into it.
- Files in the project are the agent's to change, so read the diff before you run them. That goes for scripts that your git hooks or shell startup files call or link to. Git hooks and settings are closed to it, except those of a bare repo kept inside the project, such as a test fixture.
- `git init`, `git clone`, `git rebase`, `git remote add` and `git push -u` do not work inside, nor do commits in a submodule, because they write to closed parts of `.git`. Tests that create repos fail there, and so does writing a file named `HEAD`.
- A hard link already in the project that points at an outside file can be read and written.
- A project's own Pi settings, extensions and skills are never loaded. Pi may say the project is not trusted and suggest `/trust`: ignore it, saving a choice there closes Pi.
- `sandbox-exec` is marked deprecated by Apple. The check is what says it still works on your system.

## Licence

MIT. Pi is MIT too, by its own authors.
