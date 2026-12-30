// The Edit prompt control in the title bar of a Coding session: it opens an editor prefilled with the conversation's
// latest prompt of the reader's, and sending places the revision as a new message the agent answers. The transcript
// is append-only: the original message stays, so nothing of the conversation's history is lost.
//
// The control rides the title bar through a page hold, because Coding draws no session-frame header for a session's
// own page (where a SessionParts header item would live). The design's per-message hover Edit needs the transcript's
// MessageFoot token, which ships in a newer Pi Roam than the 1.12.0 this plugin builds against.
import { Button, ButtonLink, Drawer, Modal, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, sessionOf, Translations } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import { inputAuthor, inputMentions, type SentMention, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	EditIcon,
	ErrorLine,
	pageHold,
	useAction,
	useHeld,
	useMe,
	useMessages,
	useNarrowViewport,
	usePageView,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { type ModalRouteProps, modalRouteView, useModalRouteHref } from "@earendil-works/pi-roam/v1/web/kit";
import { usePaneConversations } from "@earendil-works/pi-roam/v1/web/sessions";
import { useEffect, useEffectEvent, useState } from "react";
import { EditPromptModalRoute, editPromptRoute } from "./edit-prompt-route.ts";
import { messages } from "./messages.ts";
import { editablePromptsPlugin } from "./plugin.ts";

export default defineFacet((_host, self) => {
	// Coding's top-level session draws no session-frame header: the control rides the title bar there.
	pageHold(self, CodingEditPrompt);
	modalRouteView(self, { id: EditPromptModalRoute, route: editPromptRoute, component: EditPromptModal });
	self.contribute(Translations, messages.translations);
});

/** The title-bar control for the Coding session the page shows. */
function CodingEditPrompt() {
	const page = usePageView();
	const current =
		page.kind === "app" && page.app.id === CodingApp && page.target?.kind === "workspace"
			? page.path.at(-1)
			: undefined;
	const session =
		current?.kind === SessionWorkspace.name && current.present ? sessionOf(current.workspace) : undefined;
	if (session === undefined) return null;
	return (
		<TitleBarItem id={editablePromptsPlugin.id("title-bar")}>
			<EditPromptLink session={session} />
		</TitleBarItem>
	);
}

/** The header control: opens the editor for the session's main conversation. */
function EditPromptLink({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const href = useModalRouteHref();
	return (
		<ButtonLink
			aria-haspopup="dialog"
			data-editable-prompts-open=""
			density="compact"
			hierarchy="tertiary"
			href={href(EditPromptModalRoute, editPromptRoute.format(session))}
			iconStart={<EditIcon />}
		>
			{t("edit")}
		</ButtonLink>
	);
}

/** The editor over the page: its title names the dialog. */
function EditPromptModal({ route, close }: ModalRouteProps<SessionId>) {
	const { t } = useMessages(messages);
	const narrow = useNarrowViewport();
	const Frame = narrow ? Drawer : Modal;
	return (
		<Frame.Root
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<Frame.Portal>
				<Frame.Backdrop />
				<Frame.Viewport>
					<Frame.Popup>
						<header>
							<Frame.Title>{t("edit")}</Frame.Title>
						</header>
						<EditPrompt onClose={close} session={route.value} />
					</Frame.Popup>
				</Frame.Viewport>
			</Frame.Portal>
		</Frame.Root>
	);
}

/** One committed entry as the feed answers it: what the editor reads of it. */
type EntryLike = {
	readonly id?: number;
	readonly kind: string;
	readonly data?: unknown;
	readonly model?: readonly { readonly content?: unknown }[];
};

/** A user message's content part: words (images and other parts the editor leaves out). */
type TextPart = { readonly type: string; readonly text?: string };

/** What the sender of the entry said: the words of its said parts (the sender block and the mentions' expansions dropped by `saidParts`). */
function saidText(item: EntryLike): string {
	const content = item.model?.[0]?.content;
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	return saidParts(content as readonly TextPart[], item)
		.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join("\n\n");
}

/** The revised prompt as send parts: the words, and each mention whose stored place still holds its `@<label>`. */
function sendParts(text: string, mentions: readonly SentMention[]) {
	const parts: (
		| string
		| {
				readonly kind: "mention";
				readonly label: string;
				readonly subject: unknown;
				readonly type: SentMention["type"];
		  }
	)[] = [];
	let from = 0;
	for (const { type, subject, label, at, end } of mentions) {
		if (at < from || text.slice(at, end) !== `@${label}`) continue;
		if (at > from) parts.push(text.slice(from, at));
		parts.push({ kind: "mention", type, subject, label });
		from = end;
	}
	if (from < text.length) parts.push(text.slice(from));
	return parts;
}

/** The editor: the conversation's latest prompt of the reader's prefilled; sending the revision as a new message. */
function EditPrompt({ onClose, session }: { readonly onClose: () => void; readonly session: SessionId }) {
	const me = useMe();
	const panes = usePaneConversations(session);
	const main = panes.kind === "ready" ? panes.conversations.find((each) => each.kind === "main") : undefined;
	const key = main?.kind === "main" ? main.conversation : undefined;
	const hold = useHeld(AgentConversation, key === undefined ? undefined : { session, conversation: key }, []);
	const { t } = useMessages(messages);
	const [prompt, setPrompt] = useState<
		{ readonly mentions: readonly SentMention[]; readonly text: string } | undefined
	>(undefined);
	const [notEditable, setNotEditable] = useState(false);
	const feed = hold.kind === "ready" ? hold.held : undefined;
	const load = useAction(feed);
	const saveAction = useAction(feed);
	const run = useEffectEvent(load.overlap);
	const person = me?.kind === "person" ? me.person : undefined;

	useEffect(() => {
		const read = feed?.can.read;
		if (feed === undefined || read === undefined || person === undefined) return;
		void run(async (ctx) => read.entries({ limit: 100 }, ctx)).then((result) => {
			if (result.kind !== "done") return;
			// The conversation's latest typed prompt of the reader's: entry ids rise as the conversation grows, so
			// the highest own entry is the newest, whatever order the page answers in (chat messages and other
			// plugins' sends carry another author, or none).
			let latest: EntryLike | undefined;
			for (const item of result.value.items as EntryLike[]) {
				const author = inputAuthor(item);
				if (author?.kind !== "person" || author.person !== person) continue;
				if (latest === undefined || (item.id ?? 0) > (latest.id ?? 0)) latest = item;
			}
			if (latest === undefined) {
				setNotEditable(true);
				return;
			}
			setPrompt({ mentions: inputMentions(latest), text: saidText(latest) });
		});
	}, [feed, person]);

	const save = () => {
		const send = feed?.can.send;
		if (prompt === undefined || send === undefined) return;
		void saveAction
			.run(async (ctx) => {
				await send.submit(
					{
						parts: sendParts(prompt.text, prompt.mentions),
						requestId: crypto.randomUUID(),
						whenBusy: "steer",
					},
					ctx,
				);
				return undefined;
			})
			.then((result) => {
				if (result.kind === "done") onClose();
			});
	};

	if (key === undefined || hold.kind === "loading") return null;
	if (hold.kind === "unavailable") return <ErrorLine text={hold.why ?? t("unavailable")} />;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;

	return (
		<Stack gap="small">
			{prompt === undefined ? (
				notEditable ? (
					<Text>{t("unavailable")}</Text>
				) : null
			) : (
				<>
					<TextArea
						aria-label={t("field")}
						autoFocus
						rows={2}
						value={prompt.text}
						onValueChange={(value) => setPrompt({ ...prompt, text: value })}
					/>
					<Stack direction="row" gap="small">
						<Button data-editable-prompts-send pending={saveAction.pending} onClick={save}>
							{t("save")}
						</Button>
						<Button density="compact" hierarchy="tertiary" onClick={onClose}>
							{t("cancel")}
						</Button>
					</Stack>
					<ErrorLine text={saveAction.error} />
				</>
			)}
		</Stack>
	);
}
