# pitter

The [engineering playbook](https://github.com/vnykmshr/playbook)'s way of working, in a small context, on the [Pi coding agent](https://github.com/earendil-works/pi). It is for jobs that should not carry a large one.

The playbook is the point. Pi supplies the small start, and a box keeps the agent to one project. DeepSeek is the default model and can be swapped.

Nothing here is ready to use yet. What works today is the check, on macOS. Run it from the project you want to open:

```sh
node <pitter>/bin/pitter.js check
```

It plants test files outside the project and tries to reach them through Pi's own tools, a symlink, a socket and a child process. Every attempt has to succeed without the box and fail inside it. Then it has Pi load the playbook inside the box, and tries a push against the playbook's gate. It needs the playbook installed with `scripts/install.sh --target agents`.

## What the box does not do

- What Pi reads goes to the model's provider. The project's own secrets are inside the box.
- The network is open, local ports included, so a command can send what it has read.
- Files in the project are the agent's to change, so read the diff before you run them. Git hooks and settings are closed to it.
- `git init`, `git clone`, `git rebase`, `git remote add` and `git push -u` do not work inside, nor do commits in a submodule, because they write to closed parts of `.git`. Tests that create repos fail there, and so does writing a file named `HEAD`.
- A hard link already in the project that points at an outside file is readable.
- `sandbox-exec` is marked deprecated by Apple. The check is what says it still works on your system.
