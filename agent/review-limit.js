// Loaded in the fresh reviewer only. Ends it once its cost passes the limit: after the commands of
// the turn, which may be saving a finding, and before the next paid call.
export default function (pi) {
	const limit = Number(process.env.MORRIS_REVIEW_LIMIT);
	let spent = 0;
	pi.on("turn_end", (event, ctx) => {
		spent += event.message.usage?.cost?.total ?? 0;
		if (event.message.stopReason === "toolUse" && spent > limit) ctx.abort();
	});
}
