// Lets a failing command fail its pipeline, so that `npm test | tail && ...` stops there.
// Not where something stops reading early: the command before it then dies of a closed pipe, and
// `if git diff | grep -q x` would answer no although x is there.
const STOPS_EARLY = /\bhead\b|\b(?:[efz]?grep|rg)\b[^|;&\n]*\s(?:-\w*[qm]|--quiet|--silent|--max-count)|\bsed\b[^|\n]*q|\bawk\b.*exit/;

// Tried in a subshell first: a shell without the option, such as dash, would end there.
export const pipefail = (command) => (/[^|]\|[^|]/.test(command) && !STOPS_EARLY.test(command) ? "(set -o pipefail) 2>/dev/null && set -o pipefail\n" : "");

export function addPipefail(pi) {
	pi.on("tool_call", (event) => {
		if (event.toolName === "bash" && typeof event.input.command === "string") event.input.command = pipefail(event.input.command) + event.input.command;
	});
}
