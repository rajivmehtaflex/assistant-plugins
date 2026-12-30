import assert from "node:assert/strict";
import { it } from "node:test";
import { greetingFor } from "../greeting.ts";

it("uses IST morning, afternoon, evening and night windows", () => {
	const cases = [
		["2025-01-01T23:30:00.000Z", "Morning"], // 05:00 IST
		["2025-01-01T06:29:00.000Z", "Morning"], // 11:59 IST
		["2025-01-01T06:30:00.000Z", "Afternoon"], // 12:00 IST
		["2025-01-01T11:29:00.000Z", "Afternoon"], // 16:59 IST
		["2025-01-01T11:30:00.000Z", "Evening"], // 17:00 IST
		["2025-01-01T15:29:00.000Z", "Evening"], // 20:59 IST
		["2025-01-01T15:30:00.000Z", "Night"], // 21:00 IST
		["2025-01-01T23:29:00.000Z", "Night"], // 04:59 IST
	];

	for (const [instant, expected] of cases) {
		assert.equal(greetingFor("Mantra", new Date(instant)), `Hello Mantra Good ${expected}`);
	}
});

it("normalizes surrounding and repeated whitespace in a name", () => {
	assert.equal(greetingFor("  Mantra   Rao  ", new Date("2025-01-01T23:30:00.000Z")), "Hello Mantra Rao Good Morning");
});

it("rejects an empty name", () => {
	assert.throws(() => greetingFor("   ", new Date("2025-01-01T23:30:00.000Z")), /name is required/i);
});
