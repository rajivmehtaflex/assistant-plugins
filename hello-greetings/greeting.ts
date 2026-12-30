const istHour = new Intl.DateTimeFormat("en-IN", {
	timeZone: "Asia/Kolkata",
	hour: "2-digit",
	hourCycle: "h23",
});

/** Formats a greeting from the current (or supplied) instant, using India Standard Time. */
export function greetingFor(name: string, now: Date = new Date()): string {
	const recipient = name.trim().replace(/\s+/g, " ");
	if (recipient.length === 0) throw new Error("A name is required to greet someone.");

	const hour = Number(istHour.format(now));
	const timeOfDay =
		hour >= 5 && hour < 12
			? "Morning"
			: hour >= 12 && hour < 17
				? "Afternoon"
				: hour >= 17 && hour < 21
					? "Evening"
					: "Night";
	return `Hello ${recipient} Good ${timeOfDay}`;
}
