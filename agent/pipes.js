// Lets a failing command fail its pipeline, so that `npm test | tail && ...` stops there.
// Not where the command after a pipe stops reading early: the one before it then dies of a closed
// pipe, and `if git diff | grep -q x` would answer no although x is there.
// The lengths are capped: this runs on whatever the model writes, and must not hang on it.
const READER = /(?<!\|)\|(?!\|)&?(?:\s|\\\n|#[^\n]*\n)*(?:[({]\s*|\w+=(?:'[^'|]*'|"[^"|]*"|[^\s|'"]*)\s+|\d?[<>][^\s|&]+\s+|(?:command|env|time|if|!)\s+)*[\\\"']?(?:[\w./-]*\/)?(\w+)(?=((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^|;&)\n'"\\]){0,500}))/g;
const always = /^/;
const grep = /\s(?:-\w*[qmlL]|--(?:quiet|silent|max-count|files-with(?:out)?-match(?:es)?)\b)/;
const awk = /(?:^|[\s;{}()'"])exit\b/;
const STOPS_EARLY = {
	head: always,
	grep, egrep: grep, fgrep: grep, zgrep: grep, rg: grep,
	sed: /[\s'";{}\d$!/]I?q\d*(?:$|[\s;}'"])/,
	awk, gawk: awk, mawk: awk,
};
// `yes` never ends by itself, whatever reads it.
const ENDLESS = /(?:^|[;&({\n]|\b(?:if|then|do|else)\s)[ \t]*(?:\/[\w./-]*\/)?yes(?=[\s|])[^|;&\n]{0,200}\|/;
const HEAD_IN_GROUP = /\|\s*[({][^|)}]{0,500}[;\n]\s*head\b/;
const LEAVES_LOOP = /\|(?:\s|\\\n)*(?:\w+=(?:'[^'|]*'|"[^"|]*"|[^\s|'"]*)\s+)*while\b(?:(?!\bdone\b)[\s\S]){0,1000}?(?:[;&|{\n]|\b(?:then|do|else)\s)\s*(?:break|exit|return)\b/;

const stopsEarly = (command) =>
	[ENDLESS, HEAD_IN_GROUP, LEAVES_LOOP].some((shape) => shape.test(command)) || [...command.matchAll(READER)].some(([, name, args]) => Object.hasOwn(STOPS_EARLY, name) && STOPS_EARLY[name].test(args));

// Tried in a subshell first: a shell without the option, such as dash, would end there.
export const pipefail = (command) => (/[^|]\|[^|]/.test(command) && !stopsEarly(command) ? "(set -o pipefail) 2>/dev/null && set -o pipefail\n" : "");

export function addPipefail(pi) {
	pi.on("tool_call", (event) => {
		if (event.toolName === "bash" && typeof event.input.command === "string") event.input.command = pipefail(event.input.command) + event.input.command;
	});
}
