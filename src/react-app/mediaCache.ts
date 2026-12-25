// Only cache attachment bytes. Expiring URLs and credentials never enter Cache Storage.
const mediaExtension = /\.(?:jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|m4a|aac|mp3|wav|ogg|oga|opus|flac|amr|caf|aiff?|mp4|mov|m4v|webm|mkv|avi|3gp|mpeg|mpg)$/i;
const maxFile = 50 * 1024 * 1024;
type Session = { userId: string; sessionId?: string };
const scope = (s: Session) => "stratchat-media-v1-" + JSON.stringify([s.userId, s.sessionId]);

export function isMedia(name: string, size: number) {
	return mediaExtension.test(name) && Number.isSafeInteger(size) && size > 0 && size <= maxFile;
}

export class MediaCache {
	private readonly name: string;
	private readonly limit: number;
	private pending = new Map<string, Promise<Blob>>();
	private memory = new Map<string, Blob>();
	private writes = Promise.resolve();
	private closed = false;

	constructor(session: Session, limit = 128 * 1024 * 1024) {
		this.name = scope(session);
		this.limit = limit;
	}

	private async address(key: string, size: number) {
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
		const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
		return new URL(`/__stratchat_media/${id}?bytes=${size}`, location.origin).href;
	}

	private remember(key: string, blob: Blob) {
		this.memory.delete(key);
		this.memory.set(key, blob);
		let bytes = 0;
		for (const [index, [k, item]] of [...this.memory].reverse().entries()) {
			bytes += item.size;
			if (bytes > Math.min(this.limit, 64 * 1024 * 1024) || index >= 256)
				this.memory.delete(k);
		}
	}

	async store(key: string, blob: Blob) {
		if (this.closed || !blob.size || blob.size > this.limit) return;
		this.remember(key, blob);
		// Serialize writes so concurrent downloads share the same byte budget.
		this.writes = this.writes.then(async () => {
			if (this.closed) return;
			const address = await this.address(key, blob.size);
			const cache = await caches.open(this.name);
			const entries = (await cache.keys()).filter(r => r.url !== address);
			let total = blob.size;
			for (const [index, entry] of entries.reverse().entries()) {
				total += Number(new URL(entry.url).searchParams.get("bytes"));
				if (total > this.limit || index >= 255) await cache.delete(entry);
			}
			if (!this.closed) await cache.put(address, new Response(blob, {
				headers: { "Content-Type": "application/octet-stream" },
			}));
		}).catch(() => { /* Storage disabled or full: keep the bounded memory copy. */ });
		await this.writes;
	}

	get(key: string, size: number, download: () => Promise<Blob>): Promise<Blob> {
		if (this.closed) return Promise.reject(new DOMException("Session ended", "AbortError"));
		const cached = this.memory.get(key);
		if (cached?.size === size) return Promise.resolve(cached);
		const id = JSON.stringify([key, size]);
		const pending = this.pending.get(id);
		if (pending) return pending;
		const task = this.load(key, size, download).finally(() => this.pending.delete(id));
		this.pending.set(id, task);
		return task;
	}

	async cached(key: string, size: number) {
		if (this.closed) throw new DOMException("Session ended", "AbortError");
		const memory = this.memory.get(key);
		if (memory?.size === size) return memory;
		let hit: Blob | undefined;
		try {
			const address = await this.address(key, size);
			const response = await caches.match(address, { cacheName: this.name });
			if (response) hit = await response.blob();
		} catch { /* A cache miss must not prevent a download. */ }
		if (this.closed) throw new DOMException("Session ended", "AbortError");
		if (hit?.size === size) {
			this.remember(key, hit);
			return hit;
		}
	}

	private async load(key: string, size: number, download: () => Promise<Blob>) {
		const hit = await this.cached(key, size);
		if (hit) return hit;
		const blob = await download();
		if (this.closed) throw new DOMException("Session ended", "AbortError");
		if (blob.size !== size) throw new TypeError("Incomplete attachment");
		await this.store(key, blob);
		if (this.closed) throw new DOMException("Session ended", "AbortError");
		return blob;
	}

	async clear() {
		this.closed = true;
		this.memory.clear();
		await this.writes;
		try { await caches.delete(this.name); } catch { /* Storage unavailable. */ }
	}
}

let current: { name: string; cache: MediaCache } | undefined;
export function mediaCache(session: Session) {
	const name = scope(session);
	if (current?.name !== name) {
		void current?.cache.clear();
		current = { name, cache: new MediaCache(session) };
	}
	return current.cache;
}

export async function clearMediaCache(session: Session) {
	const name = scope(session);
	if (current?.name === name) {
		const old = current.cache;
		current = undefined;
		await old.clear();
	} else {
		await new MediaCache(session).clear();
	}
}
