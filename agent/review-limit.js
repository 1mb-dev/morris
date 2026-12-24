import { addPipefail } from "./pipes.js";

// Loaded in the fresh reviewer only, which gets the agent's rule for pipes too. Ends it once its cost
// passes the limit: after the commands of the turn, which may be saving a finding, and before the next
// paid call. Summarising a long session is a paid call that ends no turn, so it is switched off.
export default function (pi) {
	addPipefail(pi);
	const limit = Number(process.env.MORRIS_REVIEW_LIMIT);
	let spent = 0;
	pi.on("turn_end", (event, ctx) => {
		spent += event.message.usage?.cost?.total ?? 0;
		if (event.message.stopReason === "toolUse" && spent > limit) ctx.abort();
	});
	pi.on("session_before_compact", () => ({ cancel: true }));
}
