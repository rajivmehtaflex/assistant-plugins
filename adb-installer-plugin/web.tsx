// Web facet: renders a standalone in-chat card with an Open button inside the transcript.
// Clicking Open launches an Elanor Modal displaying the wrapped `index.html` in a
// same-origin `<iframe allow="usb" />`, connected to the active session's project folder
// via a validated `postMessage` bridge and authenticated `InstallerScanner` Chord RPC.
import { Button, FileCard, Modal, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import { OpenInFullIcon, useAction, useHeld, useMe, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ToolCard, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useRef, useState } from "react";
import { APP_ROUTE_PATH, InstallerScanner, OPEN_INSTALLER_TOOL, type UiEventName } from "./contract.ts";
import { messages } from "./messages.ts";

const SCANNER_READ = ["ready"] as const;

const INSTALLER_CARD: ToolCard = {
	describe: () => ({ kind: "tool", verb: messages.message("cardVerb") }),
	running: () => ({ kind: "tool", verb: messages.message("cardRunning") }),
	summary: (count) => ({ message: messages.message("cardSummary", count), count }),
	hasResult: (call) => call.status === "done",
	result: ({ call }) => <InstallerChatCard session={call.session} />,
	callDetail: ({ call }) => <InstallerChatCard session={call.session} />,
	standalone: true,
	item: ({ call }) => <InstallerChatCard session={call.session} />,
};

export default defineFacet((_host, self) => {
	toolCard(self, OPEN_INSTALLER_TOOL, INSTALLER_CARD);
	self.contribute(Translations, messages.translations);
});

const TRACE_EVENTS = new Set<UiEventName>([
	"modal_opened",
	"modal_closed",
	"modal_popout",
	"iframe_ready",
	"scan_requested",
	"scan_completed",
	"scan_failed",
	"apk_selected",
	"install_started",
	"install_completed",
	"install_failed",
]);

/** In-chat card containing the Open button, Modal pop-up overlay, and iframe RPC bridge. */
function InstallerChatCard({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const me = useMe();
	const [open, setOpen] = useState(false);
	const iframeRef = useRef<HTMLIFrameElement>(null);

	const location = useConversationLocation(session, undefined);
	const projectFolder = location.kind === "ready" ? location.chosen?.folder : undefined;

	const hold = useHeld(InstallerScanner, me?.kind === "person" ? {} : undefined, SCANNER_READ);
	const scanFn = hold.kind === "ready" ? hold.held.can.read?.scan : undefined;
	const readApkFn = hold.kind === "ready" ? hold.held.can.read?.readApk : undefined;
	const logFn = hold.kind === "ready" ? hold.held.can.read?.logEvent : undefined;
	const scanAction = useAction(hold.kind === "ready" ? hold.held : undefined);
	const readAction = useAction(hold.kind === "ready" ? hold.held : undefined);
	const logAction = useAction(hold.kind === "ready" ? hold.held : undefined);

	const trace = useCallback(
		(event: UiEventName, detail?: string) => {
			if (logFn === undefined) return;
			void logAction.run((ctx) => logFn({ event, ...(detail === undefined ? {} : { detail }) }, ctx));
		},
		[logAction, logFn],
	);

	const sendToIframe = useCallback((payload: Record<string, unknown>) => {
		const target = iframeRef.current?.contentWindow;
		if (target === null || target === undefined) return;
		target.postMessage(payload, window.location.origin);
	}, []);

	const runScan = useCallback(
		(trigger: string) => {
			if (projectFolder === undefined || projectFolder === "") {
				trace("scan_failed", `trigger=${trigger} reason="no_project_folder"`);
				sendToIframe({
					type: "adb-installer:scan-result",
					folder: null,
					apks: [],
					error: "No project folder is set for this chat session.",
				});
				return;
			}
			if (scanFn === undefined) {
				trace("scan_failed", `trigger=${trigger} reason="scanner_unavailable"`);
				sendToIframe({
					type: "adb-installer:scan-result",
					folder: projectFolder,
					apks: [],
					error: "Project scanner is not ready yet. Please try again in a moment.",
				});
				return;
			}
			void scanAction.run(async (ctx) => {
				try {
					const result = await scanFn({ folder: projectFolder }, ctx);
					sendToIframe({
						type: "adb-installer:scan-result",
						folder: result.folder,
						apks: result.apks,
						scannedAt: result.scannedAt,
						error: null,
					});
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					sendToIframe({
						type: "adb-installer:scan-result",
						folder: projectFolder,
						apks: [],
						error: msg,
					});
				}
			});
		},
		[projectFolder, scanAction, scanFn, sendToIframe, trace],
	);

	const runReadApk = useCallback(
		(relativePath: string) => {
			if (projectFolder === undefined || projectFolder === "") {
				sendToIframe({
					type: "adb-installer:apk-bytes",
					relativePath,
					error: "No project folder is set for this chat session.",
				});
				return;
			}
			if (readApkFn === undefined) {
				sendToIframe({
					type: "adb-installer:apk-bytes",
					relativePath,
					error: "APK reader is not ready yet. Please try again in a moment.",
				});
				return;
			}
			void readAction.run(async (ctx) => {
				try {
					const result = await readApkFn({ folder: projectFolder, relativePath }, ctx);
					sendToIframe({
						type: "adb-installer:apk-bytes",
						relativePath: result.relativePath,
						name: result.name,
						size: result.size,
						base64: result.base64,
						error: null,
					});
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					sendToIframe({
						type: "adb-installer:apk-bytes",
						relativePath,
						error: msg,
					});
				}
			});
		},
		[projectFolder, readAction, readApkFn, sendToIframe],
	);

	useEffect(() => {
		if (!open) return;
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== window.location.origin) return;
			if (event.source !== iframeRef.current?.contentWindow) return;
			const data = event.data as {
				type?: unknown;
				trigger?: unknown;
				relativePath?: unknown;
				event?: unknown;
				detail?: unknown;
			} | null;
			if (data === null || typeof data !== "object") return;

			if (data.type === "adb-installer:ready") {
				trace("iframe_ready", projectFolder === undefined ? undefined : `folder=${JSON.stringify(projectFolder)}`);
				runScan("auto");
				return;
			}
			if (data.type === "adb-installer:scan") {
				const trigger = typeof data.trigger === "string" ? data.trigger : "scan";
				runScan(trigger);
				return;
			}
			if (data.type === "adb-installer:read-apk" && typeof data.relativePath === "string") {
				runReadApk(data.relativePath);
				return;
			}
			if (data.type === "adb-installer:log" && typeof data.event === "string") {
				const name = data.event as UiEventName;
				if (TRACE_EVENTS.has(name)) {
					trace(name, typeof data.detail === "string" ? data.detail : undefined);
				}
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [open, projectFolder, runReadApk, runScan, trace]);

	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		trace(next ? "modal_opened" : "modal_closed");
	};

	const popOut = () => {
		trace("modal_popout");
		window.open(APP_ROUTE_PATH, "_blank", "noopener,noreferrer");
	};

	return (
		<>
			<FileCard.Root data-adb-installer-card="">
				<FileCard.Icon>
					<OpenInFullIcon />
				</FileCard.Icon>
				<FileCard.Title render={<button onClick={() => handleOpenChange(true)} type="button" />}>
					{t("title")}
				</FileCard.Title>
				<FileCard.Description>{t("cardDescription")}</FileCard.Description>
				<FileCard.Actions>
					<Button data-adb-installer-open="" onClick={() => handleOpenChange(true)}>
						{t("open")}
					</Button>
				</FileCard.Actions>
			</FileCard.Root>

			<Modal.Root onOpenChange={handleOpenChange} open={open}>
				<Modal.Portal>
					<Modal.Backdrop variant="blur" />
					<Modal.Viewport>
						<Modal.Popup
							data-adb-installer-modal=""
							style={{
								width: "min(1160px, 94vw)",
								maxWidth: "94vw",
								height: "min(860px, 90vh)",
								display: "flex",
								flexDirection: "column",
								overflow: "hidden",
							}}
						>
							<Stack
								align="center"
								direction="row"
								gap="small"
								style={{
									justifyContent: "space-between",
									padding: "12px 16px",
									borderBottom: "1px solid var(--border-subtle, #252a30)",
								}}
							>
								<Modal.Title>
									<Text>{t("title")}</Text>
								</Modal.Title>
								<Stack align="center" direction="row" gap="small">
									<Button data-adb-installer-popout="" hierarchy="tertiary" onClick={popOut}>
										{t("popOut")}
									</Button>
									<Modal.Close render={<Button hierarchy="tertiary">{t("close")}</Button>} />
								</Stack>
							</Stack>

							<Modal.Body style={{ flex: 1, padding: 0, overflow: "hidden" }}>
								<iframe
									allow="usb"
									data-adb-installer-frame=""
									ref={iframeRef}
									src={APP_ROUTE_PATH}
									style={{ width: "100%", height: "100%", border: 0, display: "block" }}
									title={t("title")}
								/>
							</Modal.Body>
						</Modal.Popup>
					</Modal.Viewport>
				</Modal.Portal>
			</Modal.Root>
		</>
	);
}
