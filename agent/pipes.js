// Lets a failing command fail its pipeline, so that `npm test | tail && ...` stops there.
// Not where the command after a pipe stops reading early: the one before it then dies of a closed
// pipe, and `if git diff | grep -q x` would answer no although x is there.
const READER = /(?<!\|)\|(?!\|)&?\s*(?:[({]\s*|\w+=\S*\s+)*(?:[\w./-]*\/)?(\w+)(?=((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^|;&)\n'"\\])*))/g;
const always = /^/;
const grep = /\s(?:-\w*[qmlL]|--(?:quiet|silent|max-count|files-with(?:out)?-match(?:es)?)\b)/;
const awk = /(?:^|[\s;{}()'"])exit\b/;
const STOPS_EARLY = {
	head: always, read: always,
	grep, egrep: grep, fgrep: grep, zgrep: grep, rg: grep,
	sed: /[\s'";{}\d$!/]q\d*(?:$|[\s;}'"])/,
	awk, gawk: awk, mawk: awk,
};
// `yes` never ends by itself, whatever reads it.
const ENDLESS = /\byes(?:\s+[^\s|]+)?\s*\|/;
const LEAVES_LOOP = /\|\s*(?:\w+=\S*\s+)*while\b(?:(?!\bdone\b)[\s\S])*\b(?:break|exit|return)\b/;

const stopsEarly = (command) =>
	ENDLESS.test(command) || LEAVES_LOOP.test(command) || [...command.matchAll(READER)].some(([, name, args]) => Object.hasOwn(STOPS_EARLY, name) && STOPS_EARLY[name].test(args));

// Tried in a subshell first: a shell without the option, such as dash, would end there.
export const pipefail = (command) => (/[^|]\|[^|]/.test(command) && !stopsEarly(command) ? "(set -o pipefail) 2>/dev/null && set -o pipefail\n" : "");

export function addPipefail(pi) {
	pi.on("tool_call", (event) => {
		if (event.toolName === "bash" && typeof event.input.command === "string") event.input.command = pipefail(event.input.command) + event.input.command;
	});
}
