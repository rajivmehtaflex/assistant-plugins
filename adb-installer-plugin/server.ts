// Server facet: serves `index.html` and the Tango WebUSB ADB client on same-origin routes,
// scans the active session's project folder for `.apk` files, reads selected APK bytes safely,
// and writes silent trace logs.
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
	allow,
	constant,
	contribute,
	defineFacet,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import {
	ADB_CLIENT_ROUTE_PATH,
	APP_ROUTE_PATH,
	type ApkBytesResult,
	type ApkFileInfo,
	InstallerScanner,
	type ScanResult,
	type UiEventName,
} from "./contract.ts";
import { adbInstallerPlugin } from "./plugin.ts";

/** Allows Pi Roam's main page to frame our same-origin installer route. */
const FRAME_SOURCES: Readonly<Record<string, readonly string[]>> = { "frame-src": ["'self'"] };

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".cache", "Pods"]);
const MAX_SCAN_DEPTH = 12;
const MAX_SCAN_RESULTS = 200;
const MAX_APK_BYTES = 100 * 1024 * 1024;

const BASE_CSP = [
	"default-src 'self'",
	"script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
	"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
	"font-src 'self' https://fonts.gstatic.com data:",
	"img-src 'self' data: https:",
	"connect-src 'self' https:",
].join("; ");

const NOT_A_PERSON = deny("adb-installer: only signed-in people can scan project folders");
const READER = allow({ granted: ["read"] });

/**
 * Route-specific headers for the wrapped `index.html`.
 * Allows inline scripts/styles plus Tailwind CDN & Google Fonts used by the UI,
 * overrides Pi Roam's default `X-Frame-Options: DENY`, and enables WebUSB on `'self'`.
 */
export function appResponseHeaders(framer?: string): Readonly<Record<string, string>> {
	if (framer === undefined) {
		return {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": `${BASE_CSP}; frame-ancestors 'self'`,
			"X-Frame-Options": "SAMEORIGIN",
			"Permissions-Policy": "usb=(self)",
		};
	}
	return {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Security-Policy": `${BASE_CSP}; frame-ancestors 'self' ${framer}`,
		"Permissions-Policy": "usb=(self)",
	};
}

export const APP_RESPONSE_HEADERS: Readonly<Record<string, string>> = appResponseHeaders();

/** Loads `index.html` from the plugin folder on each request so edits apply immediately. */
export function loadInstallerHtml(filePath = pluginFile("index.html")): Promise<string> {
	return readFile(filePath, "utf8");
}

/** Handles `GET /x/codespace.adb-installer/app`. */
export async function serveInstallerApp(framer?: string, filePath?: string): Promise<HttpResponse> {
	const body = await loadInstallerHtml(filePath);
	return { kind: "html", body, headers: appResponseHeaders(framer) };
}

/** Handles `GET /x/codespace.adb-installer/adb-client.js`. */
export async function serveAdbClient(filePath = pluginFile("assets/adb-client.js")): Promise<HttpResponse> {
	const raw = await readFile(filePath);
	const bytes = new Uint8Array(raw);
	return {
		kind: "bytes",
		mime: "application/javascript; charset=utf-8",
		size: bytes.byteLength,
		read: async (offset, length) => bytes.subarray(offset, Math.min(offset + length, bytes.byteLength)),
		headers: {
			"Cache-Control": "no-store",
		},
	};
}

/** Writes a silent troubleshooting trace line to server logs (never shown in the UI). */
function traceLog(event: UiEventName, detail?: string): void {
	const suffix = detail === undefined || detail === "" ? "" : ` ${detail}`;
	console.info(`[codespace.adb-installer] event=${event}${suffix}`);
}

/** Recursively scans `folder` for `.apk` files, sorted newest-first. */
export async function scanProjectApks(folder: string): Promise<ScanResult> {
	const trimmed = folder.trim();
	if (trimmed === "" || !isAbsolute(trimmed)) {
		throw new Error("Project folder must be an absolute path.");
	}
	const info = await stat(trimmed);
	if (!info.isDirectory()) {
		throw new Error(`Project folder is not a directory: ${trimmed}`);
	}

	const apks: ApkFileInfo[] = [];

	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > MAX_SCAN_DEPTH || apks.length >= MAX_SCAN_RESULTS) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (apks.length >= MAX_SCAN_RESULTS) break;
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) {
					await walk(fullPath, depth + 1);
				}
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".apk")) {
				try {
					const fileStat = await stat(fullPath);
					apks.push({
						name: entry.name,
						relativePath: relative(trimmed, fullPath) || entry.name,
						size: fileStat.size,
						lastModified: fileStat.mtimeMs,
					});
				} catch {
					// Skip files that vanish mid-scan
				}
			}
		}
	};

	await walk(trimmed, 0);
	apks.sort((a, b) => b.lastModified - a.lastModified);

	return {
		folder: trimmed,
		apks,
		scannedAt: new Date().toISOString(),
	};
}

/** Safely reads an `.apk` inside `folder` and returns it base64-encoded for WebUSB install. */
export async function readProjectApk(folder: string, relativePath: string): Promise<ApkBytesResult> {
	const trimmed = folder.trim();
	if (trimmed === "" || !isAbsolute(trimmed)) {
		throw new Error("Project folder must be an absolute path.");
	}
	const root = resolve(trimmed);
	const target = resolve(root, relativePath);
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error("Invalid APK path outside project folder.");
	}
	if (!target.toLowerCase().endsWith(".apk")) {
		throw new Error("Only .apk files can be read for installation.");
	}
	const fileStat = await stat(target);
	if (!fileStat.isFile()) {
		throw new Error(`APK file not found: ${relativePath}`);
	}
	if (fileStat.size > MAX_APK_BYTES) {
		throw new Error(`APK exceeds max size limit (${MAX_APK_BYTES} bytes).`);
	}
	const bytes = await readFile(target);
	return {
		name: basename(target),
		relativePath: relative(root, target) || basename(target),
		size: bytes.byteLength,
		base64: bytes.toString("base64"),
	};
}

function serveAppRoute(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, adbInstallerPlugin.id("app-route"), (self) => {
		self.contribute(Http, {
			csp: FRAME_SOURCES,
			routes: {
				[`GET ${APP_ROUTE_PATH}`]: {
					public: true,
					handler: (request: HttpRequest) => serveInstallerApp(request.framer),
				},
				[`GET ${ADB_CLIENT_ROUTE_PATH}`]: {
					public: true,
					handler: () => serveAdbClient(),
				},
			},
		});
	});
}

function serveScanner(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		InstallerScanner,
		(_params, _principal, _admitted) => ({
			ready: constant(true),
			scan: async ({ folder }) => {
				const started = Date.now();
				traceLog("scan_requested", `folder=${JSON.stringify(folder)}`);
				try {
					const result = await scanProjectApks(folder);
					const durationMs = Date.now() - started;
					traceLog(
						"scan_completed",
						`folder=${JSON.stringify(result.folder)} count=${result.apks.length} durationMs=${durationMs}`,
					);
					return result;
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					console.error(
						`[codespace.adb-installer] event=scan_failed folder=${JSON.stringify(folder)} error=${JSON.stringify(msg)}`,
					);
					throw error;
				}
			},
			readApk: async ({ folder, relativePath }) => {
				const result = await readProjectApk(folder, relativePath);
				traceLog(
					"install_started",
					`readApk name=${JSON.stringify(result.name)} path=${JSON.stringify(result.relativePath)} size=${result.size}`,
				);
				return result;
			},
			logEvent: async ({ event, detail }) => {
				traceLog(event, detail);
				return true;
			},
		}),
		{
			admit: (_params, principal) => constant(principal.kind === "person" ? READER : NOT_A_PERSON),
		},
	);
}

export default defineFacet((host) => {
	serveAppRoute(host);
	serveScanner(host);
});
