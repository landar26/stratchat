import type { MediaCache } from "./mediaCache";

export const videoBlock = 512 * 1024;

export function videoParts(cache: MediaCache, key: string, size: number, sign: () => Promise<string>) {
	let signed: Promise<string> | undefined;
	async function read(offset: number) {
		if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) throw new RangeError();
		const start = Math.floor(offset / videoBlock) * videoBlock;
		const end = Math.min(start + videoBlock, size);
		const part = await cache.get(`video/${size}/${start}/${key}`, end - start, async () => {
			const range = `bytes=${start}-${end - 1}`;
			for (let attempt = 0; attempt < 2; attempt++) {
				const ticket = (signed ??= sign());
				const response = await fetch(await ticket, {
					headers: { Range: range },
					credentials: "omit",
					cache: "no-store",
				});
				const actual = response.headers.get("Content-Range");
				// A cross-origin bucket may not expose Content-Range. The cache also checks length.
				if (response.status === 206 && (!actual || actual === `bytes ${start}-${end - 1}/${size}`))
					return response.blob();
				await response.body?.cancel();
				if (![401, 403].includes(response.status)) break;
				if (signed === ticket) signed = undefined;
			}
			throw new Error("Invalid video range");
		});
		return part.slice(offset - start);
	}
	async function complete() {
		const parts: Blob[] = [];
		for (let offset = 0; offset < size; offset += videoBlock) parts.push(await read(offset));
		return new Blob(parts);
	}
	return { read, complete };
}
