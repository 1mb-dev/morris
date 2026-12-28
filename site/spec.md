# Can this step fail? A build spec

## Summary
> Paste the step that runs your tests. Learn whether it fails when they do, and why.
> One page of plain HTML, CSS and JavaScript. No framework, no build step, no server.

If something here is unclear, ask before you build it. If there is nobody to ask, say what you assumed.

## Idea
- **Audience:** developers about to trust a green tick.
- **When:** now and then, when a test step is new or changed. On a phone or a desktop.
- **Headline:** "Can go red.", "Can't go red." or "Can't tell.", with the reason.
- **Why:** some steps stay green whatever the tests do. "Red" means the run is marked failed.

## The page
Words in quotes are given: use them exactly. Keep any words you add short and plain.

- Title and heading: "Can this step fail?"
- Under it: "Paste the step that runs your tests, and see whether it fails when they do."
- A text box, "The step", holding `npm test | tee log.txt` at first, with its answer already showing.
- "Where it runs": "GitHub Actions, no `shell:` set", "GitHub Actions, `shell: bash`", "package.json script". The first is chosen.
- "The check": the commands found in the step. Pick the likeliest; the reader can change it. If none looks like a check, ask.
- The answer.
- "Nothing you paste leaves this page."
- `404.html` says "Nothing here." and links to the page.

## Behaviour
The question: the chosen command fails every time it runs, and every other command succeeds, even one that starts the same program, except one that always fails, such as `false`. Does the step end as failed? A condition on something the paste does not show, or a search such as `grep`, can go either way: if that changes the verdict, it is "Can't tell."

The answer has two parts, updated as the reader types.

**The verdict**, one of:
- "Can go red."
- "Can't go red."
- "Can't tell."

**The reason**, one or two sentences naming the part that decides it. For "Can't go red.", also give a change that works, if there is one: with it the step fails when the check fails and passes when the check passes, in the place chosen. Pasted back into the page, the changed step is "Can go red."

The verdicts below are fixed. The reasons show the content; the wording is yours. In this table `\|` stands for a plain `|`.

| Step | Where | Verdict | Reason |
|---|---|---|---|
| `npm test` | all three | Can go red. | If `npm test` fails, so does the step. |
| `npm test \| tee log.txt` | no `shell:` set | Can't go red. | The pipe passes on `tee`'s result, not the tests'. With `shell: bash` it can. |
| the same | `shell: bash` | Can go red. | Here a pipe fails if any part does. |
| the same | package.json | Can't go red. | The pipe passes on `tee`'s result. `bash -o pipefail -c 'npm test \| tee log.txt'` does not. |
| `npm test \|\| true` | all three | Can't go red. | `\|\| true` turns any failure into a pass. Take it off. |

A step can be several lines, as in a workflow's `run:` block. If the paste starts with `run:` or `- run:`, on one line or as a block, judge what follows it. If it is a `"name": "command"` line from package.json, judge the command, with its JSON escapes undone. `check.js` does this, in both functions.

The answer must match what really happens on Ubuntu: bash 5 for the two GitHub places, and `sh`, which is dash there, for package.json. If macOS differs, say so in the reason; the verdict stays Ubuntu's.

## What the page cannot see
The page reads the step, not the programs it starts. That alone does not make the answer "Can't tell.". But every "Can go red." is followed by one line saying what it rests on, and how to be sure: break a test on purpose and run the step. If the check is a package.json script, suggest picking that place, then pasting the script over the step. That line is the page's, not part of the reason.

"Can't tell." is for a step whose own result cannot be worked out from what was pasted. Say what is missing. If part of the step's own text is missing from the paste, be firm only when nothing that could stand there would change the verdict. It is not a safe default: using it where the shell has one clear answer is a fault. A wrong firm answer is worse.

An empty box, or a sound step with no check chosen yet: no verdict, and `judge` is not called.

## Screen states
| State | What shows |
|---|---|
| First visit | The example and its answer |
| Empty box, or a sound step with no check chosen yet | No verdict, and one line saying what to do next |
| Answered | Verdict, reason, and for "Can go red." the line on what it rests on |
| Broken shell, half typed | "Can't tell.", naming the broken part |

## Architecture
- A folder of static files, `public/`: `index.html`, `style.css`, `app.js`, `check.js`, `favicon.svg`, `404.html`, `robots.txt`, `_headers`.
- `package.json` at the root sets `"type": "module"`; tests live outside `public/`.
- No packages when the page runs. Nothing from another site.
- Nothing pasted is sent, stored or put in the address bar. Pasted text is only ever shown as text.
- `_headers` sets a content security policy allowing the page's own files and the scripts Cloudflare adds.
- The judging code is separate from the page, in `public/check.js`, an ES module that exports:
  - `commands(step)`: every command in the step, as an array of strings, in order, nested ones too, each with its arguments and without redirections. An assignment is not a command. A string given to `bash -c` or `sh -c` is shell too: list the commands in it. A command written twice is listed once, and judged as failing every time it runs. `commands("")` is `[]`.
  - `judge(step, place, command)`: `{ verdict, reason }`. `place` is `"github"`, `"github-bash"` or `"package"`. `verdict` is `"can"`, `"cannot"` or `"unknown"`. `command` is one of the strings from `commands(step)`; any other throws an Error. If the shell cannot parse the step, `judge` returns `"unknown"` whatever the command, the reason names the broken part, and `commands` returns what it could read before the break. The page shows this even when no check is chosen.

## Look and access
- Calm: one column, system fonts, one large thing, the answer. No images but the favicon, no animation.
- Colours and spacing as custom properties in `:root`. Light and dark from `prefers-color-scheme`.
- No sideways scrolling at 320 px. Touch targets at least 44 px. Text contrast at least 4.5:1.
- Everything works by keyboard, with visible focus. A changed answer is announced to screen readers.
- `lang`, a description and a viewport are set.

## Out of scope
Whole workflow files, other shells, Windows, other CI services, fetching a repo, saved history, a second page but `404.html`, deployment.

## Build order
1. `check.js` and its tests. No page yet.
2. The page, with every screen state.
3. Headers, keyboard, contrast, small screens.
4. Go through the acceptance table and say what you could not check.

## Acceptance
| It is done when | How to check |
|---|---|
| Every row of the table above gives its verdict | `npm test` |
| Tests cover the steps you think are hard, each verdict with a source you can name | `npm test` |
| Each test has failed once, for the right reason | say how |
| Nothing is loaded from elsewhere | `grep -rnEi "[:\"'(= ]//[a-z0-9]" public` shows only links and the favicon's `xmlns` |
| The page works under its own policy | No inline script, style or `on...` handler: say the command that shows it. The local server does not send `_headers` |
| The page is served and its files load | `python3 -m http.server -d public`, then `curl -sI` on each file |
| Layout, dark mode, keyboard | needs a browser: say whether you looked |

## Hand back
- The command you ran for each claim, and its result.
- Every word on the page that was not given here.
- What you did not check, and what the page may get wrong.

## Prompt
Give this to your coding agent, with the spec:

> Read the whole of spec.md before you write anything. Build it in its build order. Go through the acceptance table before you say it is done, and tell me what you did not check.

---
Shaped with [Gist](https://gist.1mb.dev).
