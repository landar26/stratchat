import { nanoid } from "nanoid";

export function prefixedId(prefix: string, size = 16): string {
	return `${prefix}_${nanoid(size)}`;
}

export function randomToken(bytes = 32): string {
	const buf = new Uint8Array(bytes);
	crypto.getRandomValues(buf);
	return toBase64Url(buf);
}

export function toBase64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(input),
	);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}

export function generateSixDigitCode(): string {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return String(buf[0] % 1_000_000).padStart(6, "0");
}

export function makePairKey(a: string, b: string): string {
	return a < b ? `${a}:${b}` : `${b}:${a}`;
}
