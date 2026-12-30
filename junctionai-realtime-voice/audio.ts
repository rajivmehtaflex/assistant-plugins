/**
 * Pure PCM helpers shared by the browser call engine and the node tests.
 * Audio is mono 16-bit little-endian PCM at 24 kHz on the wire, base64 encoded.
 */

/** Average-pool downsample; matches the dictation plugin's approach. */
export function downsampleTo(
	input: Float32Array,
	inputRate: number,
	outputRate: number,
): Float32Array<ArrayBuffer> {
	if (inputRate === outputRate) return input.slice();
	if (input.length === 0) return new Float32Array(0);
	const ratio = inputRate / outputRate;
	const newLength = Math.max(1, Math.round(input.length / ratio));
	const output = new Float32Array(newLength);
	let offsetResult = 0;
	let offsetBuffer = 0;
	while (offsetResult < newLength) {
		const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
		let sum = 0;
		let count = 0;
		for (
			let i = offsetBuffer;
			i < nextOffsetBuffer && i < input.length;
			i += 1
		) {
			sum += input[i] ?? 0;
			count += 1;
		}
		output[offsetResult] = count > 0 ? sum / count : 0;
		offsetResult += 1;
		offsetBuffer = nextOffsetBuffer;
	}
	return output;
}

export function float32ToPcm16(input: Float32Array): Int16Array {
	const output = new Int16Array(input.length);
	for (let i = 0; i < input.length; i += 1) {
		const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
		output[i] = Math.round(clamped * 0x7fff);
	}
	return output;
}

export function pcm16ToFloat32(input: Int16Array): Float32Array<ArrayBuffer> {
	const output = new Float32Array(input.length);
	for (let i = 0; i < input.length; i += 1)
		output[i] = (input[i] ?? 0) / 0x8000;
	return output;
}

export function pcm16ToBase64(input: Int16Array): string {
	const bytes = new Uint8Array(input.length * 2);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < input.length; i += 1)
		view.setInt16(i * 2, input[i] ?? 0, true);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1)
		binary += String.fromCharCode(bytes[i] ?? 0);
	return btoa(binary);
}

export function base64ToPcm16(value: string): Int16Array {
	const binary = atob(value);
	if (binary.length % 2 !== 0)
		throw new Error("base64 PCM payload has a trailing odd byte");
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	const view = new DataView(bytes.buffer);
	const output = new Int16Array(bytes.length / 2);
	for (let i = 0; i < output.length; i += 1)
		output[i] = view.getInt16(i * 2, true);
	return output;
}
