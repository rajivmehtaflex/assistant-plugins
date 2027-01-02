import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import {
	AdbDaemonWebUsbDevice,
	AdbDaemonWebUsbDeviceManager,
	AdbDefaultInterfaceFilter,
} from "@yume-chan/adb-daemon-webusb";
import { ReadableStream } from "@yume-chan/stream-extra";

export interface ConnectedInfo {
	readonly serial: string;
	readonly name: string;
	readonly model?: string;
}

export interface InstallProgress {
	readonly stage: "authenticating" | "pushing" | "installing" | "cleaning";
	readonly percent: number;
	readonly message: string;
}

const CREDENTIAL_STORE_NAME = "PiRoamWebApkInstaller";
const CHUNK_SIZE = 64 * 1024;

let currentAdb: Adb | null = null;
const credentialStore = new AdbWebCredentialStore(CREDENTIAL_STORE_NAME);

async function openTransport(
	rawDevice: USBDevice,
	onProgress?: (info: InstallProgress) => void,
): Promise<Adb> {
	const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
	if (!manager) {
		throw new Error("WebUSB is not supported in this browser.");
	}

	const devices = await manager.getDevices();
	const matched = devices.find((d) => d.raw === rawDevice || (d.serial && d.serial === rawDevice.serialNumber));
	const device = matched ?? new AdbDaemonWebUsbDevice(rawDevice, AdbDefaultInterfaceFilter, navigator.usb);

	let connection;
	try {
		connection = await device.connect();
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.toLowerCase().includes("claim interface") || msg.toLowerCase().includes("busy")) {
			throw new Error(
				"USB interface is busy. Close Android Studio, other WebADB tabs, or run 'adb kill-server' in your terminal.",
			);
		}
		throw err;
	}

	onProgress?.({
		stage: "authenticating",
		percent: 8,
		message: "Accept 'Allow USB debugging?' on your phone...",
	});

	const transport = await AdbDaemonTransport.authenticate({
		serial: device.serial,
		connection,
		credentialStore,
	});

	return new Adb(transport);
}

async function ensureConnected(
	rawDevice: USBDevice,
	onProgress?: (info: InstallProgress) => void,
): Promise<Adb> {
	if (currentAdb) {
		return currentAdb;
	}
	currentAdb = await openTransport(rawDevice, onProgress);
	return currentAdb;
}

async function disconnect(): Promise<void> {
	if (currentAdb) {
		try {
			await currentAdb.close();
		} catch {
			// Ignore close errors if cable was unplugged
		} finally {
			currentAdb = null;
		}
	}
}

async function installApkBytes(
	rawDevice: USBDevice,
	filename: string,
	bytes: Uint8Array,
	onProgress?: (info: InstallProgress) => void,
): Promise<string> {
	let adb: Adb;
	try {
		adb = await ensureConnected(rawDevice, onProgress);
	} catch (err) {
		currentAdb = null;
		throw err;
	}

	const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
	const remotePath = `/data/local/tmp/${Date.now()}_${safeName}`;
	const total = bytes.byteLength || 1;

	onProgress?.({
		stage: "pushing",
		percent: 15,
		message: `Pushing ${filename} (${(total / 1024).toFixed(1)} KB)...`,
	});

	let offset = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.byteLength) {
				controller.close();
				return;
			}
			const end = Math.min(offset + CHUNK_SIZE, bytes.byteLength);
			controller.enqueue(bytes.subarray(offset, end));
			offset = end;
			const pct = Math.min(78, 15 + Math.round((offset / total) * 63));
			onProgress?.({
				stage: "pushing",
				percent: pct,
				message: `Uploading ${(offset / 1024).toFixed(1)} KB / ${(total / 1024).toFixed(1)} KB`,
			});
		},
	});

	const sync = await adb.sync();
	try {
		await sync.write({
			filename: remotePath,
			file: stream,
		});
	} finally {
		await sync.dispose();
	}

	onProgress?.({
		stage: "installing",
		percent: 84,
		message: "Running pm install -r on device...",
	});

	const output = await adb.subprocess.noneProtocol.spawnWaitText(["pm", "install", "-r", remotePath]);

	onProgress?.({
		stage: "cleaning",
		percent: 95,
		message: "Cleaning up temporary file...",
	});

	await adb.subprocess.noneProtocol.spawnWaitText(["rm", "-f", remotePath]).catch(() => "");

	if (!output.toLowerCase().includes("success")) {
		throw new Error(output.trim() || "Package installation failed.");
	}

	return output.trim();
}

(globalThis as Record<string, unknown>).PiAdbClient = {
	installApkBytes,
	disconnect,
};
