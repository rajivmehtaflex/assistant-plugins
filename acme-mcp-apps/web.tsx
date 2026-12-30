// The MCP Apps plugin's web facet: registers `McpAppServerKind` (`thingPage` with make form, settings panel,
// Interactive Preview view, and Diagnostics / Traces view), `McpAppToolsKind` (`switchesPage`), `toolCard` for
// `MCP_APP_TOOL_NAMES.callTool` inline rendering in transcripts, and translations.

import { Button, Chip, CodeSnippet, Form, Notice, Stack, Table, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, formatTime, type JsonValue, Translations } from "@earendil-works/pi-roam/v1";
import {
	AppsIcon,
	CheckRow,
	ErrorLine,
	InputRow,
	type MakeProps,
	PickRow,
	RefreshIcon,
	RowList,
	RowNote,
	type ThingSettingsProps,
	type ThingViewProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	useMessageText,
	useThing,
	useWatch,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import {
	type CardCall,
	type Label,
	type NestedCall,
	type ToolCall,
	toolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
	MCP_APP_TOOL_NAMES,
	MCP_APP_TOOL_SWITCHES,
	type McpAppCallResult,
	McpAppDiagnosticsView,
	type McpAppListToolsResult,
	McpAppPreviewView,
	type McpAppRunId,
	type McpAppServerId,
	type McpAppServerInput,
	McpAppServerKind,
	type McpAppStatus,
	type McpAppTool,
	McpAppToolsKind,
	type McpAppTraceEvent,
	type McpAppTraceId,
	type McpAppUiResource,
} from "./contract.ts";
import styles from "./mcp-app-frame.module.css";
import { McpAppFrame, type McpAppToolInput, type McpAppToolResult } from "./mcp-app-frame.tsx";
import { messages } from "./messages.ts";
import { mcpAppsPlugin } from "./plugin.ts";

const MCP_URL_PATTERN = /^https?:\/\/\S+$/;

const webMessages = mcpAppsPlugin.messages(
	{
		en: {
			makeMissingUrl: "Enter a Streamable HTTP MCP server URL (http:// or https://).",
			invalidUrl: "Enter a valid http:// or https:// URL.",
			clearUrl: "Clear",
			refreshTools: "Refresh tools",
			toolPickerLabel: "Tool",
			toolArgsLabel: "Arguments (JSON)",
			runTool: "Run",
			invalidArgsJson: "Arguments must be a valid JSON object.",
			noUiForTool: "Tool completed without a ui:// resource.",
			toolCallFailed: "Tool call returned an error.",
			diagnosticsAdminOnly: "Admin access on this server is required to view diagnostic traces.",
			noTraces: "No diagnostic traces recorded yet.",
			colTimestamp: "Time",
			colTraceId: "Trace ID",
			colSource: "Source",
			colLevel: "Level",
			colEvent: "Event",
			colDuration: "Duration",
			colDetail: "Detail",
			cardCalled: "Ran MCP App tool",
			cardCalledNamed: (tool: string) => `Ran ${tool}`,
			cardCalling: "Running MCP App tool",
			cardCallingNamed: (tool: string) => `Running ${tool}`,
			cardSummary: (count: number, place: "first" | "later") =>
				`${place === "first" ? "Ran" : "ran"} ${count === 1 ? "1 MCP App tool" : `${count} MCP App tools`}`,
			loadingUi: "Loading MCP App UI…",
		},
	},
	"web",
);

const SETTINGS_READ = ["url", "status"] as const;
const STATUS_READ = ["status"] as const;
const PREVIEW_READ = ["url", "status"] as const;
const DIAGNOSTICS_READ = ["url", "status"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, McpAppServerKind, {
		title: messages.message("kindTitle"),
		icon: AppsIcon,
		make: { component: McpAppServerMake },
		status: { component: McpAppServerStatusBadge, read: STATUS_READ },
		settings: { component: McpAppServerSettings, read: SETTINGS_READ },
		views: [
			{
				id: McpAppPreviewView,
				title: messages.message("viewPreview"),
				area: "main",
				component: McpAppPreviewScreen,
				read: PREVIEW_READ,
				keepMounted: true,
			},
			{
				id: McpAppDiagnosticsView,
				title: messages.message("viewDiagnostics"),
				area: "main",
				component: McpAppDiagnosticsScreen,
				read: DIAGNOSTICS_READ,
			},
		],
	});

	switchesPage(self, McpAppToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsTitle"),
		icon: AppsIcon,
		switches: MCP_APP_TOOL_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			config: { label: messages.message("toolConfig") },
			configure: { label: messages.message("toolConfigure"), line: messages.message("toolAdminOnly") },
			list_tools: { label: messages.message("toolListTools") },
			call_tool: { label: messages.message("toolCallTool") },
			make: { label: messages.message("toolMake"), line: messages.message("toolAdminOnly") },
		},
	});

	toolCard(self, MCP_APP_TOOL_NAMES.callTool, {
		describe: (call) => callToolLabel(call, "cardCalled", "cardCalledNamed"),
		running: (call) => callToolLabel(call, "cardCalling", "cardCallingNamed"),
		summary: (count, place) => ({ message: webMessages.message("cardSummary", count, place), count }),
		hasResult: (call) => call.status === "done" && extractUiPayload(call) !== undefined,
		result: ({ call }) => <TranscriptMcpAppResult call={call} />,
		callDetail: ({ call }) => <NestedMcpAppResult call={call} />,
	});

	self.contribute(Translations, [...messages.translations, ...webMessages.translations]);
});

function isValidMcpUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (!MCP_URL_PATTERN.test(trimmed) || trimmed.length > 2048) return false;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

function deriveNameFromUrl(url: string): string | undefined {
	try {
		return new URL(url).hostname || undefined;
	} catch {
		return undefined;
	}
}

/** Make form for `McpAppServerKind`: Streamable HTTP MCP URL input (name is handled by the make frame). */
function McpAppServerMake({ onState, prefill }: MakeProps<McpAppServerInput>) {
	const { t } = useMessages(messages);
	const { t: wt } = useMessages(webMessages);
	const [url, setUrl] = useState(prefill?.url ?? "");
	const trimmed = url.trim();
	const valid = trimmed !== "" && isValidMcpUrl(trimmed);

	useMakeState(onState, () => {
		if (trimmed === "") return { kind: "missing", line: wt("makeMissingUrl") };
		if (!valid) return { kind: "missing", line: wt("invalidUrl") };
		return { kind: "ready", input: { url: trimmed }, name: deriveNameFromUrl(trimmed) };
	}, [trimmed, valid, wt]);

	return (
		<div data-mcp-apps-make="">
			<RowList>
				<InputRow
					data={{ "data-mcp-apps-make-url": "" }}
					label={t("urlLabel")}
					onChange={setUrl}
					placeholder={t("urlPlaceholder")}
					value={url}
				/>
			</RowList>
		</div>
	);
}

const STATUS_SEMANTICS = {
	unconfigured: "neutral",
	connecting: "neutral",
	connected: "positive",
	failed: "negative",
} as const;

/** Status line under the thing's name on its Settings face. */
function McpAppServerStatusBadge({ held }: ThingSettingsProps<typeof McpAppServerKind, typeof STATUS_READ>) {
	const { status } = held.data;
	return <StatusIndicators status={status} />;
}

function StatusIndicators({ status }: { readonly status: McpAppStatus }) {
	const { t } = useMessages(messages);
	const statusLabel = t(status.kind);
	return (
		<div className={styles.meta} data-mcp-apps-status={status.kind}>
			<Chip.Root density="compact" semantic={STATUS_SEMANTICS[status.kind]} variant="soft">
				<Chip.Label>{statusLabel}</Chip.Label>
			</Chip.Root>
			{status.kind === "connected" ? (
				<>
					<Chip.Root
						data-mcp-apps-ui-capability={status.uiSupported ? "supported" : "unsupported"}
						density="compact"
						semantic={status.uiSupported ? "positive" : "warning"}
						variant="outline"
					>
						<Chip.Label>{status.uiSupported ? t("uiSupported") : t("uiUnsupported")}</Chip.Label>
					</Chip.Root>
					<Text>{`${status.serverName} ${status.serverVersion}`}</Text>
				</>
			) : null}
		</div>
	);
}

/** Settings panel: status badge, `ui://` capability indicator, problem notice, and `configureUrl` form. */
function McpAppServerSettings({ held, readOnly }: ThingSettingsProps<typeof McpAppServerKind, typeof SETTINGS_READ>) {
	const { url, status } = held.data;
	const { t } = useMessages(messages);
	const { t: wt } = useMessages(webMessages);
	const messageText = useMessageText();
	const configure = readOnly ? undefined : held.can.configure;
	const action = useAction(configure);

	const [draft, setDraft] = useState<string>();
	const [validationError, setValidationError] = useState<string>();

	const value = draft ?? url ?? "";
	const trimmed = value.trim();
	const currentNormalized = url ?? "";
	const dirty = trimmed !== currentNormalized;

	const save = async () => {
		if (!configure || !dirty || action.pending) return;
		if (trimmed !== "" && !isValidMcpUrl(trimmed)) {
			setValidationError(wt("invalidUrl"));
			return;
		}
		setValidationError(undefined);
		const sent = draft;
		const nextUrl = trimmed === "" ? null : trimmed;
		const res = await action.run((ctx) => configure.configureUrl({ url: nextUrl }, ctx));
		if (res.kind === "done") {
			setDraft((now) => (now === sent ? undefined : now));
		}
	};

	const clear = async () => {
		if (!configure || url === null || action.pending) return;
		setValidationError(undefined);
		const res = await action.run((ctx) => configure.configureUrl({ url: null }, ctx));
		if (res.kind === "done") {
			setDraft(undefined);
		}
	};

	const problem = status.kind === "failed" ? status.problem : status.kind === "connecting" ? status.problem : null;

	return (
		<Stack align="stretch" data-mcp-apps-settings="" gap="small">
			<StatusIndicators status={status} />
			{problem !== null ? (
				<Notice.Root
					data-mcp-apps-problem=""
					live={false}
					semantic={status.kind === "failed" ? "negative" : "information"}
				>
					<Notice.Icon />
					{problem.details !== "" ? (
						<>
							<Notice.Trigger>{messageText(problem.message)}</Notice.Trigger>
							<Notice.Detail>
								<CodeSnippet>{problem.details}</CodeSnippet>
							</Notice.Detail>
						</>
					) : (
						<Notice.Title>{messageText(problem.message)}</Notice.Title>
					)}
				</Notice.Root>
			) : null}

			{configure === undefined ? (
				<RowList>
					<ValueRow label={t("urlLabel")} value={url ?? t("unconfigured")} />
				</RowList>
			) : (
				<Form aria-label={t("urlLabel")} onFormSubmit={() => void save()}>
					<Stack align="stretch" gap="small">
						<RowList>
							<InputRow
								data={{ "data-mcp-apps-url-input": "" }}
								label={t("urlLabel")}
								onChange={(next) => {
									setDraft(next);
									if (validationError) setValidationError(undefined);
								}}
								placeholder={t("urlPlaceholder")}
								value={value}
							/>
						</RowList>
						<ErrorLine text={validationError ?? action.error} />
						<div className={styles.meta}>
							<Button data-mcp-apps-save-url="" disabled={!dirty} pending={action.pending} type="submit">
								{t("saveUrl")}
							</Button>
							{url !== null ? (
								<Button
									data-mcp-apps-clear-url=""
									disabled={action.pending}
									hierarchy="secondary"
									onClick={() => void clear()}
									type="button"
								>
									{wt("clearUrl")}
								</Button>
							) : null}
						</div>
					</Stack>
				</Form>
			)}
		</Stack>
	);
}

type PreviewState = {
	readonly tool: string;
	readonly resource: McpAppUiResource;
	readonly input: McpAppToolInput;
	readonly result: McpAppToolResult;
	readonly runId: McpAppRunId;
	readonly traceId: McpAppTraceId;
};

/** Interactive Preview view: tool picker, JSON args input, Run button, and live `McpAppFrame`. */
function McpAppPreviewScreen({ held }: ThingViewProps<typeof McpAppServerKind, typeof PREVIEW_READ>) {
	const { url, status } = held.data;
	const readAccess = held.can.read;
	const useAccess = held.can.use;
	const lastRun = useWatch(useAccess?.lastRun);

	const { t } = useMessages(messages);
	const { t: wt } = useMessages(webMessages);

	const listAction = useAction(readAccess);
	const runList = useEffectEvent(listAction.overlap);
	const readUiAction = useAction(readAccess);
	const runReadUi = useEffectEvent(readUiAction.overlap);
	const runAction = useAction(useAccess);

	const [toolsResult, setToolsResult] = useState<McpAppListToolsResult>();
	const [selectedToolName, setSelectedToolName] = useState<string>("");
	const [argsText, setArgsText] = useState<string>("{}");
	const [argsError, setArgsError] = useState<string>();
	const [lastTextResult, setLastTextResult] = useState<McpAppCallResult>();
	const [preview, setPreview] = useState<PreviewState>();
	const manualRunRef = useRef(false);

	const connectedGeneration = status.kind === "connected" ? status.generation : undefined;

	const fetchTools = useEffectEvent(async () => {
		if (!readAccess || connectedGeneration === undefined) {
			setToolsResult(undefined);
			return;
		}
		const res = await runList((ctx) => readAccess.listTools(ctx));
		if (res.kind === "done") {
			setToolsResult(res.value);
			const tools = res.value.tools;
			if (tools.length > 0 && !tools.some((entry) => entry.name === selectedToolName)) {
				const preferred =
					tools.find((entry) => entry.name === "show_dashboard" && entry.resourceUri?.startsWith("ui://")) ??
					tools.find((entry) => entry.resourceUri?.startsWith("ui://")) ??
					tools[0]!;
				setSelectedToolName(preferred.name);
			}
		}
	});

	useEffect(() => {
		if (connectedGeneration === undefined) {
			setToolsResult(undefined);
			return;
		}
		void fetchTools();
	}, [connectedGeneration]);

	// If there is already a `lastRun` with a `ui://` resource when opening Preview, hydrate its UI automatically.
	useEffect(() => {
		if (manualRunRef.current || preview !== undefined || !readAccess || !lastRun?.resourceUri) return;
		let active = true;
		void runReadUi((ctx) =>
			readAccess.readUi({ uri: lastRun.resourceUri ?? undefined, runId: lastRun.runId }, ctx),
		).then((uiRes) => {
			if (!active || uiRes.kind !== "done") return;
			setPreview({
				tool: lastRun.tool,
				resource: uiRes.value,
				input: { arguments: lastRun.arguments },
				result: {
					summary: lastRun.summary,
					isError: lastRun.isError,
					structuredContent: lastRun.structuredContent,
				},
				runId: lastRun.runId,
				traceId: lastRun.traceId,
			});
		});
		return () => {
			active = false;
		};
	}, [lastRun, preview, readAccess]);

	const tools = toolsResult?.tools ?? [];
	const selectedTool: McpAppTool | undefined = tools.find((entry) => entry.name === selectedToolName) ?? tools[0];

	const toolOptions: readonly { readonly value: string; readonly label: string }[] = useMemo(
		() =>
			tools.map((entry) => ({
				value: entry.name,
				label: entry.resourceUri
					? `${entry.title || entry.name} (${entry.resourceUri})`
					: entry.title || entry.name,
			})),
		[tools],
	);

	const handleRun = async () => {
		if (!useAccess || !selectedTool || runAction.pending) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(argsText.trim() === "" ? "{}" : argsText);
		} catch {
			setArgsError(wt("invalidArgsJson"));
			return;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			setArgsError(wt("invalidArgsJson"));
			return;
		}
		setArgsError(undefined);
		setLastTextResult(undefined);
		manualRunRef.current = true;

		const toolArgs = parsed as Record<string, unknown>;
		const res = await runAction.run(async (ctx) => {
			const callRes = await useAccess.callTool(
				{ tool: selectedTool.name, arguments: toolArgs, callerOrigin: "model" },
				ctx,
			);
			const uiReader = readAccess ?? useAccess;
			const uiResource =
				callRes.hasUi && callRes.resourceUri !== null
					? await uiReader.readUi({ uri: callRes.resourceUri, runId: callRes.runId }, ctx)
					: undefined;
			return { callRes, uiResource };
		});

		if (res.kind === "done") {
			const { callRes, uiResource } = res.value;
			setLastTextResult(callRes);
			if (uiResource !== undefined) {
				setPreview({
					tool: callRes.tool,
					resource: uiResource,
					input: { arguments: toolArgs },
					result: {
						summary: callRes.summary,
						isError: callRes.isError,
						structuredContent: callRes.structuredContent,
					},
					runId: callRes.runId,
					traceId: callRes.traceId,
				});
			} else {
				setPreview(undefined);
			}
		} else if (res.kind === "failed") {
			setPreview(undefined);
		}
	};

	return (
		<Stack align="stretch" data-mcp-apps-preview="" gap="small">
			<StatusIndicators status={status} />
			{url === null ? <RowNote>{t("noPreview")}</RowNote> : null}

			<RowList>
				{tools.length > 0 ? (
					<PickRow
						data={{ "data-mcp-apps-tool-picker": "" }}
						label={wt("toolPickerLabel")}
						onPick={(value) => setSelectedToolName(value)}
						options={toolOptions}
						pending={listAction.pending}
						presentation="dropdown"
						value={selectedTool?.name ?? ""}
					/>
				) : (
					<ValueRow label={wt("toolPickerLabel")} value={t("noTools")} />
				)}
			</RowList>

			{selectedTool?.description ? <RowNote>{selectedTool.description}</RowNote> : null}

			<Stack align="stretch" gap="xSmall">
				<Text>{wt("toolArgsLabel")}</Text>
				<TextArea
					aria-label={wt("toolArgsLabel")}
					data-mcp-apps-args=""
					monospace
					onValueChange={(next) => {
						setArgsText(next);
						if (argsError) setArgsError(undefined);
					}}
					rows={4}
					value={argsText}
				/>
			</Stack>

			<ErrorLine text={argsError ?? listAction.error ?? runAction.error ?? readUiAction.error} />

			<div className={styles.meta}>
				<Button
					data-mcp-apps-run=""
					disabled={useAccess === undefined || selectedTool === undefined || status.kind !== "connected"}
					onClick={() => void handleRun()}
					pending={runAction.pending}
					type="button"
				>
					{wt("runTool")}
				</Button>
				<Button
					data-mcp-apps-refresh-tools=""
					disabled={readAccess === undefined || status.kind !== "connected"}
					hierarchy="secondary"
					onClick={() => void fetchTools()}
					pending={listAction.pending}
					type="button"
				>
					<RefreshIcon />
					{wt("refreshTools")}
				</Button>
			</div>

			{lastTextResult !== undefined ? (
				<Notice.Root
					data-mcp-apps-last-output=""
					live={false}
					semantic={lastTextResult.isError ? "negative" : "information"}
				>
					<Notice.Icon />
					<Notice.Title>
						{lastTextResult.isError
							? lastTextResult.summary || wt("toolCallFailed")
							: lastTextResult.summary || wt("noUiForTool")}
					</Notice.Title>
				</Notice.Root>
			) : null}

			{preview !== undefined ? (
				<McpAppFrame
					frameUrl={preview.resource.framePath}
					html={preview.resource.html}
					onToolResult={(nextResult) => {
						setLastTextResult(nextResult);
					}}
					prefersBorder={preview.resource.prefersBorder ?? true}
					runId={preview.runId}
					title={preview.tool}
					tool={preview.tool}
					toolInput={preview.input}
					toolResult={preview.result}
					traceId={preview.traceId}
					useAccess={useAccess}
				/>
			) : url !== null && lastTextResult === undefined ? (
				<RowNote>{t("noPreview")}</RowNote>
			) : null}
		</Stack>
	);
}

const TRACE_LEVEL_SEMANTICS = {
	info: "neutral",
	warn: "warning",
	error: "negative",
} as const;

function extractDurationMs(event: McpAppTraceEvent): string {
	const maybe = event as McpAppTraceEvent & { readonly durationMs?: unknown };
	if (typeof maybe.durationMs === "number" && Number.isFinite(maybe.durationMs)) {
		return `${Math.round(maybe.durationMs)} ms`;
	}
	const match = /\bdurationMs[=:]\s*(\d+(?:\.\d+)?)/i.exec(event.message) ?? /\b(\d+)\s*ms\b/.exec(event.message);
	return match?.[1] ? `${match[1]} ms` : "—";
}

/** Diagnostics / Traces view: table of bounded trace events (`ts`, `traceId`, `source`, `level`, `event`, `durationMs`, `detail`). */
function McpAppDiagnosticsScreen({ held }: ThingViewProps<typeof McpAppServerKind, typeof DIAGNOSTICS_READ>) {
	const { status } = held.data;
	const diagnostics = held.can.diagnostics;
	const traces = useWatch(diagnostics?.traces);
	const { t: wt } = useMessages(webMessages);

	if (diagnostics === undefined) {
		return (
			<Stack align="stretch" data-mcp-apps-diagnostics="" gap="small">
				<StatusIndicators status={status} />
				<Notice.Root live={false} semantic="information">
					<Notice.Icon />
					<Notice.Title>{wt("diagnosticsAdminOnly")}</Notice.Title>
				</Notice.Root>
			</Stack>
		);
	}

	const rows = traces ?? [];

	return (
		<Stack align="stretch" data-mcp-apps-diagnostics="" gap="small">
			<StatusIndicators status={status} />
			{rows.length === 0 ? (
				<RowNote>{wt("noTraces")}</RowNote>
			) : (
				<Table.Container fade>
					<Table.Root className={styles.table} data-mcp-apps-traces-table="">
						<Table.Head>
							<Table.Row>
								<Table.HeaderCell measure="nowrap">{wt("colTimestamp")}</Table.HeaderCell>
								<Table.HeaderCell measure="nowrap">{wt("colTraceId")}</Table.HeaderCell>
								<Table.HeaderCell measure="nowrap">{wt("colSource")}</Table.HeaderCell>
								<Table.HeaderCell measure="nowrap">{wt("colLevel")}</Table.HeaderCell>
								<Table.HeaderCell measure="nowrap">{wt("colEvent")}</Table.HeaderCell>
								<Table.HeaderCell align="end" measure="nowrap">
									{wt("colDuration")}
								</Table.HeaderCell>
								<Table.HeaderCell>{wt("colDetail")}</Table.HeaderCell>
							</Table.Row>
						</Table.Head>
						<Table.Body>
							{[...rows].reverse().map((row) => {
								const ts = formatTime(row.at, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
								const traceLabel = row.traceId ?? row.id;
								const sourceLabel = row.untrusted ? `${row.source} (untrusted)` : row.source;
								const eventLabel = row.tool ? `${row.kind} · ${row.tool}` : row.kind;
								const detailLabel = row.runId ? `[${row.runId}] ${row.message}` : row.message;
								return (
									<Table.Row key={row.id}>
										<Table.Cell className={styles.mono} measure="nowrap">
											{ts}
										</Table.Cell>
										<Table.Cell className={styles.mono} measure="nowrap">
											{traceLabel}
										</Table.Cell>
										<Table.Cell measure="nowrap">{sourceLabel}</Table.Cell>
										<Table.Cell measure="nowrap">
											<Chip.Root
												density="compact"
												semantic={TRACE_LEVEL_SEMANTICS[row.level]}
												variant="soft"
											>
												<Chip.Label>{row.level}</Chip.Label>
											</Chip.Root>
										</Table.Cell>
										<Table.Cell className={styles.mono} measure="nowrap">
											{eventLabel}
										</Table.Cell>
										<Table.Cell align="end" className={styles.mono} measure="nowrap">
											{extractDurationMs(row)}
										</Table.Cell>
										<Table.Cell className={styles.detailText}>{detailLabel}</Table.Cell>
									</Table.Row>
								);
							})}
						</Table.Body>
					</Table.Root>
				</Table.Container>
			)}
		</Stack>
	);
}

type UiCardPayload = {
	readonly server?: McpAppServerId;
	readonly runId?: McpAppRunId;
	readonly traceId?: McpAppTraceId;
	readonly tool?: string;
	readonly summary: string;
	readonly isError: boolean;
	readonly resourceUri: string;
	readonly framePath?: string;
	readonly html?: string;
	readonly prefersBorder?: boolean;
	readonly structuredContent?: unknown;
	readonly arguments?: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseCardJson(raw: unknown): Record<string, unknown> | undefined {
	if (isRecord(raw)) return raw;
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return isRecord(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function extractUiPayload(call: {
	readonly args: CardCall["args"];
	readonly details?: JsonValue;
	readonly output?: string;
	readonly subject?: JsonValue | null;
}): UiCardPayload | undefined {
	const source = parseCardJson(call.details) ?? parseCardJson(call.output) ?? parseCardJson(call.subject ?? undefined);
	if (!source) return undefined;
	if (source.hasUi === false) return undefined;

	const uiObj = isRecord(source.ui) ? source.ui : undefined;
	const uiResourceObj = isRecord(source.uiResource) ? source.uiResource : undefined;
	const lastRunObj = isRecord(source.lastRun) ? source.lastRun : undefined;
	const resourceUri =
		asOptionalString(source.resourceUri) ?? asOptionalString(uiObj?.uri) ?? asOptionalString(lastRunObj?.resourceUri);

	if (!resourceUri || !resourceUri.startsWith("ui://")) return undefined;

	const server =
		(asOptionalString(source.server) as McpAppServerId | undefined) ??
		(call.args.kind === "object"
			? (asOptionalString(call.args.value.server) as McpAppServerId | undefined)
			: undefined);

	const runId = (asOptionalString(source.runId) ?? asOptionalString(lastRunObj?.runId)) as McpAppRunId | undefined;
	const traceId = (asOptionalString(source.traceId) ?? asOptionalString(lastRunObj?.traceId)) as
		| McpAppTraceId
		| undefined;
	const tool =
		asOptionalString(source.tool) ??
		asOptionalString(lastRunObj?.tool) ??
		(call.args.kind === "object" ? asOptionalString(call.args.value.tool) : undefined);

	const framePath =
		asOptionalString(source.framePath) ??
		asOptionalString(uiResourceObj?.framePath) ??
		asOptionalString(lastRunObj?.framePath);
	const html = asOptionalString(source.html) ?? asOptionalString(uiObj?.html);
	const prefersBorder =
		typeof source.prefersBorder === "boolean"
			? source.prefersBorder
			: typeof uiObj?.prefersBorder === "boolean"
				? uiObj.prefersBorder
				: undefined;
	const summary =
		typeof source.summary === "string"
			? source.summary
			: typeof lastRunObj?.summary === "string"
				? lastRunObj.summary
				: "";
	const isError =
		typeof source.isError === "boolean"
			? source.isError
			: typeof lastRunObj?.isError === "boolean"
				? lastRunObj.isError
				: false;
	const structuredContent =
		"structuredContent" in source
			? source.structuredContent
			: lastRunObj && "structuredContent" in lastRunObj
				? lastRunObj.structuredContent
				: undefined;

	const argsFromCall =
		call.args.kind === "object" && isRecord(call.args.value.arguments)
			? call.args.value.arguments
			: lastRunObj && isRecord(lastRunObj.arguments)
				? lastRunObj.arguments
				: undefined;

	return {
		server,
		runId,
		traceId,
		tool,
		summary,
		isError,
		resourceUri,
		framePath,
		html,
		prefersBorder,
		structuredContent,
		arguments: argsFromCall,
	};
}

function callToolLabel(
	call: CardCall,
	unnamed: "cardCalled" | "cardCalling",
	named: "cardCalledNamed" | "cardCallingNamed",
): Label {
	const tool =
		call.args.kind === "object" && typeof call.args.value.tool === "string" ? call.args.value.tool : undefined;
	return tool
		? { kind: "tool", verb: webMessages.message(named, tool), object: tool }
		: { kind: "tool", verb: webMessages.message(unnamed) };
}

function TranscriptMcpAppResult({ call }: { readonly call: ToolCall }) {
	const payload = extractUiPayload(call);
	if (payload === undefined) return null;
	return <InlineMcpAppCard call={call} payload={payload} />;
}

function NestedMcpAppResult({ call }: { readonly call: NestedCall }) {
	const payload = extractUiPayload(call);
	if (payload === undefined) return null;
	return <InlineMcpAppCard call={call} payload={payload} />;
}

function InlineMcpAppCard({ call, payload }: { readonly call: CardCall; readonly payload: UiCardPayload }) {
	const { t: wt } = useMessages(webMessages);
	const hold = useThing(McpAppServerKind, call.session, payload.server, []);
	const readAccess = hold.kind === "ready" ? hold.held.can.read : undefined;
	const useAccess = hold.kind === "ready" ? hold.held.can.use : undefined;
	const action = useAction(readAccess);
	const fetchUi = useEffectEvent(action.overlap);
	const [fetchedUi, setFetchedUi] = useState<McpAppUiResource>();

	useEffect(() => {
		if (!readAccess) return;
		let active = true;
		setFetchedUi(undefined);
		void fetchUi((ctx) =>
			readAccess.readUi(
				payload.runId !== undefined
					? { uri: payload.resourceUri, runId: payload.runId }
					: { uri: payload.resourceUri },
				ctx,
			),
		).then((res) => {
			if (active && res.kind === "done") setFetchedUi(res.value);
		});
		return () => {
			active = false;
		};
	}, [payload.resourceUri, payload.runId, readAccess]);

	const frameUrl = fetchedUi?.framePath;
	const html = fetchedUi?.html ?? (action.error !== undefined ? payload.html : undefined);
	if (frameUrl === undefined && html === undefined) {
		if (action.error !== undefined) {
			return <ErrorLine text={action.error} />;
		}
		if (hold.kind === "failed") {
			return <ErrorLine text={hold.error} />;
		}
		if (hold.kind === "unavailable") {
			return <ErrorLine text={hold.why ?? wt("noUiForTool")} />;
		}
		if (hold.kind === "ready" && readAccess === undefined) {
			return <ErrorLine text={wt("noUiForTool")} />;
		}
		return <Text data-mcp-apps-card-loading="">{wt("loadingUi")}</Text>;
	}

	return (
		<McpAppFrame
			frameUrl={frameUrl}
			html={html}
			prefersBorder={fetchedUi?.prefersBorder ?? payload.prefersBorder ?? true}
			runId={payload.runId}
			title={payload.tool ?? payload.resourceUri}
			tool={payload.tool}
			toolInput={payload.arguments ? { arguments: payload.arguments } : undefined}
			toolResult={{
				summary: payload.summary,
				isError: payload.isError,
				structuredContent: payload.structuredContent,
			}}
			traceId={payload.traceId}
			useAccess={useAccess}
		/>
	);
}
