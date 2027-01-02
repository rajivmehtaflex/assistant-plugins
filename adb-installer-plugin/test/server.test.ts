import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APP_ROUTE_PATH } from "../contract.ts";
import { APP_RESPONSE_HEADERS, readProjectApk, scanProjectApks, serveAdbClient, serveInstallerApp } from "../server.ts";

test("serveInstallerApp returns the wrapped index.html with WebUSB-ready headers", async () => {
	const response = await serveInstallerApp(undefined, fileURLToPath(new URL("../index.html", import.meta.url)));
	assert.equal(response.kind, "html");
	assert.match(response.body, /Web APK Installer/);
	assert.match(response.body, /0 APK found/);
	assert.equal(APP_ROUTE_PATH, "/x/codespace.adb-installer/app");
	assert.equal(String(response.headers?.["Content-Type"]), APP_RESPONSE_HEADERS["Content-Type"]);
	assert.equal(String(response.headers?.["X-Frame-Options"]), "SAMEORIGIN");
	assert.equal(String(response.headers?.["Permissions-Policy"]), "usb=(self)");
	assert.match(String(response.headers?.["Content-Security-Policy"] ?? ""), /frame-ancestors 'self'/);
	assert.match(String(response.headers?.["Content-Security-Policy"] ?? ""), /https:\/\/cdn\.tailwindcss\.com/);
});

test("scanProjectApks finds nested APKs, skips ignored dirs, and sorts newest-first", async () => {
	const root = await mkdtemp(join(tmpdir(), "adb-scan-test-"));
	try {
		await mkdir(join(root, "app/build"), { recursive: true });
		await mkdir(join(root, "node_modules/fake"), { recursive: true });
		await mkdir(join(root, ".git/objects"), { recursive: true });

		const olderApk = join(root, "old.apk");
		const newerApk = join(root, "app/build/new.APK");
		await writeFile(olderApk, "old");
		await writeFile(newerApk, "new-bytes");
		await writeFile(join(root, "readme.txt"), "ignore");
		await writeFile(join(root, "node_modules/fake/skip.apk"), "skip");
		await writeFile(join(root, ".git/objects/skip2.apk"), "skip");

		await utimes(olderApk, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
		await utimes(newerApk, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));

		const result = await scanProjectApks(root);
		assert.equal(result.folder, root);
		assert.equal(result.apks.length, 2);
		assert.equal(result.apks[0]?.name, "new.APK");
		assert.equal(result.apks[0]?.relativePath, "app/build/new.APK");
		assert.equal(result.apks[0]?.size, 9);
		assert.equal(result.apks[1]?.name, "old.apk");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("scanProjectApks returns empty list for a folder with no APKs", async () => {
	const root = await mkdtemp(join(tmpdir(), "adb-scan-empty-"));
	try {
		await writeFile(join(root, "notes.md"), "hello");
		const result = await scanProjectApks(root);
		assert.equal(result.apks.length, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("scanProjectApks rejects relative paths", async () => {
	await assert.rejects(() => scanProjectApks("relative/path"), /absolute path/);
});

test("readProjectApk reads valid APK bytes and rejects path traversal", async () => {
	const root = await mkdtemp(join(tmpdir(), "adb-read-test-"));
	try {
		await mkdir(join(root, "build"), { recursive: true });
		await writeFile(join(root, "build/app.apk"), Buffer.from("PK\x03\x04test"));
		const read = await readProjectApk(root, "build/app.apk");
		assert.equal(read.name, "app.apk");
		assert.equal(read.relativePath, "build/app.apk");
		assert.equal(read.size, 8);
		assert.equal(Buffer.from(read.base64, "base64").toString("utf8"), "PK\x03\x04test");

		await assert.rejects(() => readProjectApk(root, "../outside.apk"), /outside project folder/);
		await assert.rejects(() => readProjectApk(root, "build/not-an-apk.txt"), /Only \.apk files/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("serveAdbClient serves the bundled Tango WebUSB client script", async () => {
	const res = await serveAdbClient(fileURLToPath(new URL("../assets/adb-client.js", import.meta.url)));
	assert.equal(res.kind, "bytes");
	assert.match(res.mime, /javascript/);
	assert.ok((res.size ?? 0) > 10000);
});
