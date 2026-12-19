import assert from "node:assert/strict";
import test from "node:test";
import { MediaCache, isMedia, mediaCache, clearMediaCache } from "../src/react-app/mediaCache.ts";

const session = { userId: "user", sessionId: "session" };
const file = new Blob(["test"]);
const offline = async (): Promise<Blob> => { throw new Error("offline"); };

// Exercise the Cache Storage interface with real Request/Response bodies.
function browser() {
	const buckets = new Map<string, Map<string, Response>>();
	Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "https://example.test" } });
	Object.defineProperty(globalThis, "caches", { configurable: true, value: {
		async open(name: string) {
			const entries = buckets.get(name) ?? new Map<string, Response>();
			buckets.set(name, entries);
			return {
				keys: async () => [...entries.keys()].map(k => new Request(k)),
				put: async (key: string, value: Response) => entries.set(key, value),
				delete: async (req: Request) => entries.delete(req.url),
			};
		},
		match: async (key: string, { cacheName }: { cacheName: string }) => buckets.get(cacheName)?.get(key)?.clone(),
		delete: async (name: string) => buckets.delete(name),
	} });
	return buckets;
}

test("only supported media with a valid size enters the attachment cache", () => {
	for (const name of ["photo.HEIC", "image.png", "voice.m4a", "video.MP4", "movie.mov"])
		assert.equal(isMedia(name, 1234), true);
	for (const name of ["report.pdf", "clip.mov.exe", "voice"]) assert.equal(isMedia(name, 4), false);
	assert.equal(isMedia("a.jpg", NaN), false);
	assert.equal(isMedia("a.jpg", 0), false);
});

test("parallel previews share a fetch, reload works offline and sessions are isolated", async () => {
	const buckets = browser();
	const cache = mediaCache(session);
	let requests = 0;
	const load = () => cache.get("chat/u/photo.jpg", 4, async () => { requests++; return file; });
	await Promise.all([load(), load(), load()]);
	assert.equal(requests, 1);
	const hit = await new MediaCache(session).get("chat/u/photo.jpg", 4, offline);
	assert.equal(await hit.text(), "test");
	assert.ok(![...buckets.values()].flatMap(b => [...b.keys()]).join().includes("photo.jpg"));
	await assert.rejects(new MediaCache({ ...session, userId: "b" }).get("chat/u/photo.jpg", 4, offline));
	await assert.rejects(new MediaCache({ ...session, sessionId: "s2" }).get("chat/u/photo.jpg", 4, offline));
	await clearMediaCache(session);
	assert.equal(buckets.size, 0);
	await assert.rejects(cache.get("chat/u/photo.jpg", 4, offline));
});

test("uploaded media is immediately available and old files are evicted within the limit", async () => {
	browser();
	const cache = new MediaCache(session, 4);
	await cache.store("first", file);
	assert.equal(await cache.get("first", 4, offline), file);
	await cache.store("next", file);
	await assert.rejects(cache.get("first", 4, offline));
	assert.equal(await (await new MediaCache(session).get("next", 4, offline)).text(), "test");
});

test("failed and truncated transfers can retry, logout invalidates an in-flight response", async () => {
	const buckets = browser();
	const cache = new MediaCache(session);
	await assert.rejects(cache.get("audio", 4, offline));
	await assert.rejects(cache.get("audio", 4, async () => new Blob(["x"])));
	assert.equal(buckets.size, 0);
	let finish!: (blob: Blob) => void;
	let started!: () => void;
	const ready = new Promise<void>(resolve => { started = resolve; });
	const task = cache.get("audio", 4, () => new Promise(resolve => { finish = resolve; started(); }));
	await ready;
	await cache.clear();
	finish(file);
	await assert.rejects(task, { name: "AbortError" });
	assert.equal(buckets.size, 0);
});

test("storage restrictions leave the in-memory cache usable", async () => {
	Reflect.deleteProperty(globalThis, "caches");
	const cache = new MediaCache(session);
	await cache.get("movie", 4, async () => file);
	assert.equal(await cache.get("movie", 4, offline), file);
});
