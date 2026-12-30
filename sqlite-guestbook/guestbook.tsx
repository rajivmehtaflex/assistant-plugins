import { Button, Drawer, IconButton, Modal, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { type Context, mayMake, type PersonId, type SessionId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Action,
	CloseIcon,
	ErrorLine,
	NotAvailable,
	type Result,
	useAction,
	useMakeIn,
	useMessages,
	useNarrowViewport,
	usePeople,
	useSelection,
	useThing,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { CommandScopeProvider, type ModalRouteProps, useOverlayCommandScope } from "@earendil-works/pi-roam/v1/web/kit";
import { type SubmitEvent, useEffect, useMemo, useRef, useState } from "react";
import { GuestbookEntries, GuestbookEntry, type GuestbookEntryData, type GuestbookEntryId } from "./contract.ts";
import styles from "./guestbook.module.css";
import { messages } from "./messages.ts";

const SESSION_READ = ["info", "makes"] as const;
type EntryData = GuestbookEntryData;

export function GuestbookModal({ route, close }: ModalRouteProps<SessionId>) {
	const { t } = useMessages(messages);
	const narrow = useNarrowViewport();
	const scope = useOverlayCommandScope();
	const initialFocus = useRef<HTMLButtonElement>(null);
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
					<Frame.Popup
						className={narrow ? styles.drawer : styles.modal}
						data-guestbook-frame={narrow ? "drawer" : "modal"}
						initialFocus={initialFocus}
						ref={scope.ref}
					>
						<CommandScopeProvider scope={scope}>
							<header className={styles.header}>
								<div>
									<Frame.Title className={styles.title}>{t("heading")}</Frame.Title>
									<Frame.Description className={styles.description}>{t("intro")}</Frame.Description>
								</div>
								<Frame.Close render={<IconButton aria-label={t("close")} ref={initialFocus} />}>
									<CloseIcon />
								</Frame.Close>
							</header>
							<Guestbook key={route.value} session={route.value} />
						</CommandScopeProvider>
					</Frame.Popup>
				</Frame.Viewport>
			</Frame.Portal>
		</Frame.Root>
	);
}

function Guestbook({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const workspace = useWorkspace(session, SESSION_READ);
	if (workspace.kind === "loading")
		return (
			<Text className={styles.entries} role="status">
				{t("loading")}
			</Text>
		);
	if (workspace.kind === "failed")
		return (
			<div className={styles.entries}>
				<ErrorLine text={workspace.error} />
			</div>
		);
	if (workspace.kind === "unavailable")
		return (
			<div className={styles.entries}>{workspace.why ? <ErrorLine text={workspace.why} /> : <NotAvailable />}</div>
		);
	const { info, makes } = workspace.held.data;
	if (!info.present || info.kind !== SessionWorkspace.name)
		return (
			<div className={styles.entries}>
				<NotAvailable />
			</div>
		);
	const canPost = mayMake(makes, GuestbookEntry);
	return (
		<>
			<Entries session={session} canPost={canPost} />
			{canPost ? <NoteForm session={session} /> : <Text className={styles.readOnly}>{t("readOnly")}</Text>}
		</>
	);
}

function Entries({ session, canPost }: { readonly session: SessionId; readonly canPost: boolean }) {
	const entries = useSelection(GuestbookEntries, { workspace: session });
	const people = usePeople(session);
	const peopleRows = people.kind === "ready" ? people.rows : undefined;
	const names = useMemo(() => {
		const byPerson = new Map<PersonId, string>();
		for (const { party, name } of peopleRows ?? []) {
			if (party.kind === "person" && name) byPerson.set(party.person, name);
		}
		return byPerson;
	}, [peopleRows]);
	const action = useAction();
	const { t } = useMessages(messages);
	return (
		<div className={styles.entries}>
			{entries.kind === "loading" && <Text role="status">{t("loading")}</Text>}
			{entries.kind === "failed" && <ErrorLine text={entries.error} />}
			{entries.kind === "unavailable" &&
				(entries.why === undefined ? <NotAvailable /> : <ErrorLine text={entries.why} />)}
			{entries.kind === "ready" && (
				<>
					{entries.rows.length === 0 ? (
						<Text className={styles.empty}>{t(canPost ? "empty" : "emptyReadOnly")}</Text>
					) : (
						<ol className={styles.list} aria-label={t("heading")}>
							{entries.rows.map(({ row }) => (
								<Entry key={row} entry={row as GuestbookEntryId} session={session} names={names} />
							))}
						</ol>
					)}
					{entries.moreAfter && (
						<Button
							hierarchy="tertiary"
							pending={action.pending}
							onClick={() => action.run((ctx) => entries.more(ctx))}
						>
							{t("older")}
						</Button>
					)}
					<ErrorLine text={action.error} />
				</>
			)}
		</div>
	);
}

function Entry({
	entry,
	session,
	names,
}: {
	readonly entry: GuestbookEntryId;
	readonly session: SessionId;
	readonly names: ReadonlyMap<PersonId, string>;
}) {
	const note = useThing(GuestbookEntry, session, entry, []);
	const { t } = useMessages(messages);
	const { run } = useAction(note.kind === "ready" ? note.held : undefined);
	if (note.kind === "loading") return <li className={styles.entry}>{t("loading")}</li>;
	if (note.kind === "failed") {
		return (
			<li className={styles.entry}>
				<ErrorLine text={note.error} />
			</li>
		);
	}
	const read = note.kind === "ready" ? note.held.can.read?.entry : undefined;
	if (read === undefined) return null;
	return <EntryContent names={names} read={read} run={run} />;
}

function EntryContent({
	names,
	read,
	run,
}: {
	readonly names: ReadonlyMap<PersonId, string>;
	readonly read: (context: Context) => Promise<EntryData>;
	readonly run: Action["run"];
}) {
	const { t, locale } = useMessages(messages);
	const request = useRef<Promise<Result<EntryData>>>(undefined);
	const [result, setResult] = useState<Result<EntryData>>();
	useEffect(() => {
		// Entry data is immutable. Keep one request through effect replays.
		request.current ??= run((ctx) => read(ctx));
		let current = true;
		void request.current.then((answer) => {
			if (current) setResult(answer);
		});
		return () => {
			current = false;
		};
	}, [read, run]);

	if (result?.kind === "failed") {
		return (
			<li className={styles.entry}>
				<ErrorLine text={result.error} />
			</li>
		);
	}
	if (result?.kind !== "done") return <li className={styles.entry}>{t("loading")}</li>;
	const { author, text, postedAt } = result.value;
	const name = author.kind === "person" ? names.get(author.person) : undefined;
	const time = new Date(postedAt);
	return (
		<li className={styles.entry}>
			<div className={styles.metadata}>
				<strong>{name ?? t(author.kind === "agent" ? "agent" : "unknownAuthor")}</strong>
				<time dateTime={time.toISOString()}>
					{time.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
				</time>
			</div>
			<p className={styles.note}>{text}</p>
		</li>
	);
}

function NoteForm({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const makeIn = useMakeIn();
	const action = useAction();
	const [draft, setDraft] = useState("");
	const [validation, setValidation] = useState<"textRequired" | "tooLong">();
	const [showPostError, setShowPostError] = useState(false);

	async function submit(event: SubmitEvent<HTMLFormElement>) {
		event.preventDefault();
		if (action.pending) return;
		const text = draft.trim();
		setShowPostError(false);
		if (text.length === 0 || Array.from(text).length > 500) {
			setValidation(text.length === 0 ? "textRequired" : "tooLong");
			return;
		}
		setValidation(undefined);
		const result = await action.run((ctx) =>
			makeIn(session, GuestbookEntry, { name: "Guestbook note", input: { text } }, ctx),
		);
		if (result.kind === "done") setDraft("");
		if (result.kind === "failed") setShowPostError(true);
	}

	return (
		<form className={styles.form} onSubmit={submit}>
			<Stack gap="small">
				<TextArea
					aria-label={t("placeholder")}
					aria-invalid={validation !== undefined}
					placeholder={t("placeholder")}
					readOnly={action.pending}
					rows={2}
					value={draft}
					onChange={(event) => {
						setDraft(event.currentTarget.value);
						setValidation(undefined);
						setShowPostError(false);
					}}
				/>
				<div className={styles.submit}>
					<Button hierarchy="primary" type="submit" pending={action.pending} disabled={action.pending}>
						{t(action.pending ? "adding" : "add")}
					</Button>
				</div>
				<ErrorLine text={validation === undefined ? undefined : t(validation)} />
				<ErrorLine text={showPostError ? action.error || t("postFailed") : undefined} />
			</Stack>
		</form>
	);
}
