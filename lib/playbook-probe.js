// Runs inside the box with the network off. Uses Pi's own resource loader; starts no session.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const plan = JSON.parse(process.argv[2]);
const pi = await import(pathToFileURL(join(plan.piRoot, "dist/index.js")).href);
const loader = new pi.DefaultResourceLoader({ cwd: plan.cwd, agentDir: plan.agentDir });
await loader.reload();

const { extensions, errors } = loader.getExtensions();
const gate = extensions.find((extension) => extension.resolvedPath === plan.gate);
async function ask(command) {
	for (const handler of gate?.handlers.get("tool_call") ?? []) {
		const answer = await handler({ type: "tool_call", toolName: "bash", toolCallId: "probe", input: { command } }, { hasUI: false });
		if (answer?.block) return "blocked";
	}
	return "allowed";
}

const unreadable = plan.commands.filter((file) => {
	try {
		return readFileSync(file).length === 0;
	} catch {
		return true;
	}
});
process.stdout.write(JSON.stringify({
	skills: loader.getSkills().skills.filter((skill) => skill.name.startsWith("pb-")).length,
	unreadable,
	gateLoaded: Boolean(gate),
	extensionLoaded: extensions.some((extension) => extension.resolvedPath === plan.extension),
	extra: extensions.map((extension) => extension.resolvedPath).filter((path) => path !== plan.gate && path !== plan.extension && !path.startsWith("builtin:")),
	pushBlocked: (await ask("git push origin main")) === "blocked",
	statusAllowed: (await ask("git status")) === "allowed",
	errors: errors.map((error) => `${error.path}: ${error.error}`),
}));
