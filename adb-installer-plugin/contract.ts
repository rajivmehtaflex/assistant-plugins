// Shared, data-only contract imported by server.ts, worker.ts, and web.tsx.
import { arr, bool, method, num, obj, oneOf, opt, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { adbInstallerPlugin } from "./plugin.ts";

export { messages };

/** Same-origin route where `server.ts` serves the wrapped `index.html`. */
export const APP_ROUTE_PATH = "/x/codespace.adb-installer/app";

/** Same-origin route where `server.ts` serves the bundled Tango WebUSB ADB client. */
export const ADB_CLIENT_ROUTE_PATH = "/x/codespace.adb-installer/adb-client.js";

/** Direct agent tool name: matches between worker.ts and web.tsx's standalone toolCard. */
export const OPEN_INSTALLER_TOOL = "open_apk_installer";

/** Metadata returned for each `.apk` discovered inside the active project folder. */
export const ApkFileInfo = obj({
	name: str(),
	relativePath: str(),
	size: num(),
	lastModified: num(),
});
export type ApkFileInfo = Static<typeof ApkFileInfo>;

/** Response payload from scanning a project folder for `.apk` files. */
export const ScanResult = obj({
	folder: str(),
	apks: arr(ApkFileInfo),
	scannedAt: str(),
});
export type ScanResult = Static<typeof ScanResult>;

/** Base64-encoded APK payload returned to the browser for WebUSB installation. */
export const ApkBytesResult = obj({
	name: str(),
	relativePath: str(),
	size: num(),
	base64: str(),
});
export type ApkBytesResult = Static<typeof ApkBytesResult>;

/** UI lifecycle and interaction events traced silently in server logs. */
export const UiEventName = oneOf(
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
);
export type UiEventName = Static<typeof UiEventName>;

/** Authenticated Chord RPC for scanning the active session's project folder, reading APK bytes, and tracing UI events. */
export const InstallerScanner = adbInstallerPlugin.remote("scanner", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		ready: bool(),
	},
	methods: {
		scan: method(obj({ folder: str() }), ScanResult),
		readApk: method(obj({ folder: str(), relativePath: str() }), ApkBytesResult),
		logEvent: method(obj({ event: UiEventName, detail: opt(str()) }), bool()),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["scan", "readApk", "logEvent"] },
	},
});
