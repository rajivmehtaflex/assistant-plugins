/**
 * The one tool the Realtime model gets: `ask_pi_agent`. The model is the ears
 * and mouth; the Pi agent is the brain. When a request needs information,
 * files, skills, MCP servers, or actions, the model calls this tool, the server
 * places the question in front of a session's agent (which runs the real tool
 * calls) and hands the final answer back for the model to speak.
 *
 * This module holds the pure pieces — the tool declaration, parsing the call,
 * and finding the agent's answer — so the relay stays thin and testable.
 */

export const ASK_PI_AGENT = "ask_pi_agent";
export const MAX_QUESTION_CHARS = 4000;
/** How long the caller may wait for the agent's answer before the model says so. */
export const BRAIN_TIMEOUT_MS = 120_000;
export const BRAIN_POLL_MS = 400;
/** Let a run already under way finish this long before queuing behind it anyway. */
export const IDLE_WAIT_MS = 45_000;

/** What the model is told when the tool cannot answer with the agent's words. */
export const ANSWER_WAIT_FALLBACK =
	"Pi is still working on that. Check the session for its progress, or for an approval it may be waiting for.";
export const ANSWER_UNREADABLE =
	"That request could not be read. Please ask it again.";
export const ANSWER_NO_BRAIN =
	"This call is not connected to the user's Pi agent. Start the call from a session's composer to use Pi.";
export const ANSWER_REFUSED = "Pi could not take that request in this session.";

/** `session.update` instructions with and without a brain behind the call. */
export function instructions(brain: boolean): string {
	return brain
		? "You are the voice interface of the user's Pi Roam agent. Speak naturally and keep answers concise. For every request that needs the user's files, sessions, tools, MCP servers, skills, shell, current information, or any action in Pi — and for any question about the user's Pi setup — call ask_pi_agent with the user's request as the question, saying in one short phrase that you are checking. When the tool answers, relay that answer conversationally in plain speech: never read code, markup, or URLs aloud unless asked, and never add facts the tool did not give. Answer greetings and small talk directly."
		: "You are a helpful voice assistant. Speak naturally and keep answers concise. You have no access to the user's Pi Roam agent, files, or tools in this call: if asked about them, say so and suggest starting the call from a session's composer.";
}

/** The function tool declared to the Realtime model in `session.update`. */
export function askPiAgentDeclaration() {
	return {
		name: ASK_PI_AGENT,
		description:
			"Run a request with the user's Pi Roam agent, which holds their sessions, files, skills, MCP servers and tools. Use it for anything that needs information, lookups, or actions in Pi, and for questions about the user's Pi setup (tools, MCP servers, models). Pass the user's request word for word.",
		parameters: {
			type: "OBJECT" as const,
			properties: {
				question: {
					type: "STRING" as const,
					description: "The user's request, word for word.",
				},
			},
			required: ["question"],
		},
	};
}

/**
 * The question inside a tool call's arguments — either a parsed object or a
 * JSON string — or `null` when invalid.
 */
export function parseQuestion(arguments_: unknown): string | null {
	let parsed: unknown = arguments_;
	if (typeof arguments_ === "string") {
		try {
			parsed = JSON.parse(arguments_);
		} catch {
			return null;
		}
	}
	if (!parsed || typeof parsed !== "object") return null;
	const question = (parsed as { question?: unknown }).question;
	if (typeof question !== "string") return null;
	const trimmed = question.trim();
	if (!trimmed || trimmed.length > MAX_QUESTION_CHARS) return null;
	return trimmed;
}

/** A final answer as `SessionControl.answer` reads it. */
export interface BrainAnswer {
	text: string;
	at: number;
	author: { kind: string; person?: string } | null;
}

/**
 * The agent's answer to the input sent at `sentAt`: the first final answer
 * written after it. Answers are oldest first, so this is the one that followed
 * the input; a person's own name is checked when the answer names its author.
 */
export function answerAfter(
	answers: readonly BrainAnswer[],
	sentAt: number,
	person: string,
): string | null {
	for (const answer of answers) {
		if (answer.at < sentAt) continue;
		if (
			answer.author !== null &&
			!(answer.author.kind === "person" && answer.author.person === person)
		)
			continue;
		// An answer with no text (thinking only): nothing to speak, so the caller
		// keeps waiting until its deadline.
		const text = answer.text.trim();
		return text ? text : null;
	}
	return null;
}

/** The `function_call_output` handed back to the model: a JSON string, as the API wants. */
export function toolOutput(answer: string): string {
	return JSON.stringify({ answer });
}

/**
 * The agent's Markdown as plain words for the transcript panel (the model gets
 * the original and puts it in its own words): markup off, code blocks marked, a
 * table's cells separated by middots.
 */
export function plainText(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, " [code] ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/(\*\*|__)([\s\S]+?)\1/g, "$2")
		.replace(/(\*|_)([\s\S]+?)\1/g, "$2")
		.replace(/^[ \t]*\|?[ \t]*:?-{2,}[ \t:|-]*$/gm, "")
		.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, "$1")
		.replace(/\s*\|\s*/g, " · ")
		.replace(/^[ \t]*(?:[-*+]|\d+\.)\s+/gm, "")
		.replace(/^[ \t]+|[ \t]+$/gm, "")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\n{2,}/g, "\n")
		.trim();
}
