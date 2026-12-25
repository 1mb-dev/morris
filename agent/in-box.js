import { readdirSync } from "node:fs";
import { join } from "node:path";

// Pi's own resume line, and anything else that starts Pi on morris's folder, would run the agent
// with no box. The canary folder is there at every start and closed in the box, so being able to
// read it, or not finding it, means there is none.
export function inBox() {
	try {
		readdirSync(join(process.env.PI_CODING_AGENT_DIR ?? "", "../canary"));
		return false;
	} catch (error) {
		return error.code === "EPERM";
	}
}
