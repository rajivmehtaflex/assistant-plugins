// Web facet: renders a standalone in-chat card with an Open button inside the transcript.
// Clicking Open docks the live Flow Visualizer in a Pi Roam side panel beside the chat
// (using SessionParts + sidePart + useSessionSide) and passes authenticated WS/source tokens
// to the same-origin iframe via origin-checked postMessage.
import { Button, FileCard, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, type JsonValue, PAGE_SIGN_IN_STORAGE, Translations } from "@earendil-works/pi-roam/v1";
import { OpenInFullIcon, useMessages, plugin as webPlugin } from "@earendil-works/pi-roam/v1/web";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type CardCall,
	SessionParts,
	type SidePartProps,
	sidePart,
	type ToolCard,
	toolCard,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { APP_ROUTE_PATH, RUN_FLOW_TOOL, TOKEN_ROUTE_PATH } from "./contract.ts";
import { messages } from "./messages.ts";

type FlowRunState = {
	readonly url: string;
	readonly label: string;
};

const flowWeb = webPlugin("codespace.flow-visualizer");
const FlowSidePane = flowWeb.sidePart<undefined>("viewer");

// Lightweight per-session store so clicking Open on any card updates the docked side panel live.
const latestRuns = new Map<string, FlowRunState>();
const runListeners = new Set<(session: string, state: FlowRunState) => void>();

function setLatestRun(session: string, state: FlowRunState): void {
	latestRuns.set(session, state);
	for (const listener of runListeners) {
		listener(session, state);
	}
}

function extractRunUrl(call: CardCall, fallbackFolder: string | undefined): FlowRunState {
	const details = call as { readonly details?: JsonValue };
	const asObj =
		details.details !== undefined && details.details !== null && typeof details.details === "object"
			? (details.details as Record<string, unknown>)
			: undefined;

	if (asObj && typeof asObj.url === "string" && asObj.url !== "") {
		const script = typeof asObj.script === "string" ? asObj.script : "Flow trace";
		return { url: asObj.url, label: script };
	}

	if (call.args.kind === "object" && typeof call.args.value.script === "string") {
		const script = call.args.value.script;
		const folder = typeof call.args.value.folder === "string" ? call.args.value.folder : (fallbackFolder ?? "");
		return {
			url: `${APP_ROUTE_PATH}?script=${encodeURIComponent(script)}&folder=${encodeURIComponent(folder)}`,
			label: script,
		};
	}

	return { url: APP_ROUTE_PATH, label: "Flow trace" };
}

function getPageToken(): string {
	try {
		return sessionStorage.getItem(PAGE_SIGN_IN_STORAGE) ?? "";
	} catch {
		return "";
	}
}

async function mintStreamUrl(): Promise<string | undefined> {
	const pageToken = getPageToken();
	try {
		const response = await fetch(TOKEN_ROUTE_PATH, {
			headers: pageToken ? { Authorization: `Bearer ${pageToken}` } : {},
		});
		if (!response.ok) return undefined;
		const answer = (await response.json()) as { url?: unknown };
		return typeof answer.url === "string" && answer.url !== "" ? answer.url : undefined;
	} catch {
		return undefined;
	}
}

const FLOW_CARD: ToolCard = {
	describe: () => ({ kind: "tool", verb: messages.message("cardVerb") }),
	running: () => ({ kind: "tool", verb: messages.message("cardRunning") }),
	summary: (count) => ({ message: messages.message("cardSummary", count), count }),
	hasResult: (call) => call.status === "done",
	result: ({ call }) => <FlowChatCard call={call} />,
	callDetail: ({ call }) => <FlowChatCard call={call} />,
	standalone: true,
	item: ({ call }) => <FlowChatCard call={call} />,
};

export default defineFacet((_host, self) => {
	toolCard(self, RUN_FLOW_TOOL, FLOW_CARD);
	self.contribute(SessionParts, [
		sidePart({
			token: FlowSidePane,
			title: messages.message("title"),
			icon: OpenInFullIcon,
			component: FlowSidePanel,
			placement: "beside",
			opens: "menu",
		}),
	]);
	self.contribute(Translations, messages.translations);
});

/** In-chat card containing the Open button that docks the Flow Visualizer side panel. */
function FlowChatCard({ call }: { readonly call: CardCall }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const location = useConversationLocation(call.session, undefined);
	const folder = location.kind === "ready" ? location.chosen?.folder : undefined;
	const runState = extractRunUrl(call, folder);

	const openPanel = () => {
		setLatestRun(call.session, runState);
		if (side !== undefined) {
			side.open(FlowSidePane, undefined, { focus: true });
		} else {
			void (async () => {
				const wsUrl = await mintStreamUrl();
				const sep = runState.url.includes("?") ? "&" : "?";
				const target = wsUrl ? `${runState.url}${sep}ws=${encodeURIComponent(wsUrl)}` : runState.url;
				window.open(target, "_blank", "noopener,noreferrer");
			})();
		}
	};

	return (
		<FileCard.Root data-flow-visualizer-card="">
			<FileCard.Icon>
				<OpenInFullIcon />
			</FileCard.Icon>
			<FileCard.Title render={<button onClick={openPanel} type="button" />}>
				{`${t("title")} — ${runState.label}`}
			</FileCard.Title>
			<FileCard.Description>{t("cardDescription")}</FileCard.Description>
			<FileCard.Actions>
				<Button data-flow-visualizer-open="" onClick={openPanel}>
					{t("open")}
				</Button>
			</FileCard.Actions>
		</FileCard.Root>
	);
}

/** Docked session side panel displaying the live Flow Visualizer iframe beside the chat. */
function FlowSidePanel({ session }: SidePartProps<undefined>) {
	const { t } = useMessages(messages);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [poppingOut, setPoppingOut] = useState(false);
	const location = useConversationLocation(session, undefined);
	const sessionFolder = location.kind === "ready" ? location.chosen?.folder : undefined;
	// Without a card, the panel opens the agent monitor (`run=agent-latest`): it follows each
	// @Pi turn live (Composer → @Pi → Model → Tool:* lanes). A card click still opens that run.
	const defaultUrl = sessionFolder
		? `${APP_ROUTE_PATH}?run=agent-latest&folder=${encodeURIComponent(sessionFolder)}`
		: `${APP_ROUTE_PATH}?run=agent-latest`;
	const [runState, setRunState] = useState<FlowRunState | undefined>(() => latestRuns.get(session));

	useEffect(() => {
		const existing = latestRuns.get(session);
		if (existing !== undefined) setRunState(existing);
		const listener = (targetSession: string, next: FlowRunState) => {
			if (targetSession === session) setRunState(next);
		};
		runListeners.add(listener);
		return () => {
			runListeners.delete(listener);
		};
	}, [session]);

	const rawUrl = runState?.url ?? defaultUrl;
	// Heal a missing folder as soon as the session's location resolves, so the server's
	// auto-newest trace tailing works even when the card's call carried no folder.
	const url = useMemo(() => {
		if (sessionFolder === undefined) return rawUrl;
		try {
			const parsed = new URL(rawUrl, window.location.origin);
			const current = parsed.searchParams.get("folder");
			if (current === null || current === "") parsed.searchParams.set("folder", sessionFolder);
			return `${parsed.pathname}${parsed.search}`;
		} catch {
			return rawUrl;
		}
	}, [rawUrl, sessionFolder]);
	// The + menu default (no card clicked) is the agent monitor: it follows each @Pi turn live.
	const label = runState?.label ?? t("agentMonitor");

	const sendAuth = useCallback(async () => {
		const target = iframeRef.current?.contentWindow;
		if (target === null || target === undefined) return;
		const pageToken = getPageToken();
		const wsUrl = await mintStreamUrl();
		target.postMessage(
			{
				type: "flow-auth",
				wsUrl: wsUrl ?? null,
				pageToken: pageToken || null,
			},
			window.location.origin,
		);
	}, []);

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== window.location.origin) return;
			if (event.source !== iframeRef.current?.contentWindow) return;
			const data = event.data as { type?: unknown } | null;
			if (data?.type === "flow-ready") {
				void sendAuth();
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [sendAuth]);

	const popOut = () => {
		setPoppingOut(true);
		void (async () => {
			try {
				const wsUrl = await mintStreamUrl();
				const sep = url.includes("?") ? "&" : "?";
				const target = wsUrl ? `${url}${sep}ws=${encodeURIComponent(wsUrl)}` : url;
				window.open(target, "_blank", "noopener,noreferrer");
			} finally {
				setPoppingOut(false);
			}
		})();
	};

	return (
		// Matches the platform's own pane convention (transcript frame): the part fills its pane
		// as a flex column (`flex: 1; min-height: 0`), not `height: 100%`, and the iframe is
		// absolutely positioned so it exactly fills the remaining space at any host height.
		<div
			style={{
				display: "flex",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				width: "100%",
				overflow: "hidden",
				background: "#0f1419",
			}}
		>
			<Stack
				align="center"
				direction="row"
				gap="small"
				style={{
					justifyContent: "space-between",
					padding: "8px 12px",
					borderBottom: "1px solid var(--border-subtle, #252a30)",
					flexShrink: 0,
				}}
			>
				<Text>{`${t("title")} — ${label}`}</Text>
				<Button data-flow-visualizer-popout="" hierarchy="tertiary" onClick={popOut} pending={poppingOut}>
					{t("popOut")}
				</Button>
			</Stack>
			<div style={{ flex: 1, minHeight: 0, width: "100%", position: "relative", overflow: "hidden" }}>
				<iframe
					data-flow-visualizer-frame=""
					onLoad={() => void sendAuth()}
					ref={iframeRef}
					src={url}
					style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }}
					title={t("title")}
				/>
			</div>
		</div>
	);
}
