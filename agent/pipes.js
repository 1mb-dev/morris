// Lets a failing command fail its pipeline, so that `npm test | tail && ...` stops there.
// Only where every pipe goes straight into a command that reads to the end. After one that stops
// early, such as head, the command before it dies of a closed pipe, which is no failure.
const READS_ALL = /^(?:\s|\\\n)*(?:tail|tee|cat)(?=[\s;&)>]|$)/;

const readsAll = (command) => {
	const readers = command.split(/(?<!\|)\|(?!\|)&?/).slice(1);
	return readers.length > 0 && readers.every((reader) => READS_ALL.test(reader));
};

// Tried in a subshell first: a shell without the option, such as dash, would end there.
export const pipefail = (command) => (readsAll(command) ? "(set -o pipefail) 2>/dev/null && set -o pipefail\n" : "");

export function addPipefail(pi) {
	pi.on("tool_call", (event) => {
		if (event.toolName === "bash" && typeof event.input.command === "string") event.input.command = pipefail(event.input.command) + event.input.command;
	});
}
