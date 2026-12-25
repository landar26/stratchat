import { videoBlock, videoParts } from "../src/react-app/videoParts.ts";
import { previewSize, thumbnailFor, visualKind } from "../src/react-app/mediaPreview.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MediaCache, isMedia, mediaCache, clearMediaCache } from "../src/react-app/mediaCache.ts";

const session = { userId: "user", sessionId: "session" };

test("R2 CORS allows Range reads from the production Web origin", () => {
	const policy = JSON.parse(readFileSync(new URL("../r2-cors.json", import.meta.url), "utf8"));
	const rule = policy.rules.find(({ allowed }) =>
		allowed.origins.includes("https://stratchat.app") && allowed.methods.includes("GET") &&
		allowed.headers.includes("Range"));
	assert.ok(rule);
	assert.ok(rule.exposeHeaders.includes("Content-Range"));
	assert.ok(rule.exposeHeaders.includes("Accept-Ranges"));
	assert.ok(policy.rules.some(({ allowed }) =>
		allowed.origins.includes("https://stratchat.app") && allowed.methods.includes("PUT") &&
		allowed.headers.includes("Content-Type")));
	assert.ok(policy.rules.every(({ allowed }) => !allowed.origins.includes("*")));
});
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

test("chat history can only load a bounded sibling thumbnail", () => {
	const key = "movie.mov";
	const valid = { key: key + ".thumb.jpg", size: 98304 };
	assert.deepEqual(thumbnailFor(key, { ...valid, url: "ignored" }), valid);
	for (const invalid of [undefined, null, { key, size: 3 }, { ...valid, key: "other.thumb.jpg" },
		{ ...valid, size: 0 }, { ...valid, size: 98305 }, { ...valid, size: 1.5 }])
		assert.equal(thumbnailFor(key, invalid), undefined);
	assert.equal(visualKind("a.MOV"), "video");
	assert.equal(visualKind("a.JPEG"), "image");
	assert.equal(visualKind("a.jpg.exe"), undefined);
});

test("preview dimensions preserve aspect ratio and never upscale", () => {
	assert.deepEqual(previewSize(1920, 1080), [480, 270]);
	assert.deepEqual(previewSize(1080, 1920), [270, 480]);
	assert.deepEqual(previewSize(80, 40), [80, 40]);
});

test("video ranges support a cold seek, ticket renewal, replay and explicit download", async t => {
	browser();
	const size = videoBlock * 2 + 7;
	const offsets: number[] = [];
	let tickets = 0;
	const sign = async () => "ticket" + ++tickets;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const range = new Headers(init.headers).get("Range")!;
		const [start, end] = range.substring(6).split("-").map(Number);
		if (url === "ticket1") return new Response(null, { status: 403 });
		offsets.push(start);
		const data = new Uint8Array(end - start + 1).fill(start / videoBlock);
		return new Response(data, { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${size}` } });
	});
	const parts = videoParts(new MediaCache(session), "mov", size, sign);
	const [tail, last] = await Promise.all([parts.read(size - 3), parts.read(size - 1)]);
	assert.equal(tail.size, 3);
	assert.equal(last.size, 1);
	assert.deepEqual(offsets, [videoBlock * 2]);
	assert.equal(tickets, 2);
	const all = await parts.complete();
	assert.equal(all.size, size);
	assert.deepEqual(offsets, [videoBlock * 2, 0, videoBlock]);
	assert.deepEqual([...new Uint8Array(await all.slice(videoBlock - 1, videoBlock + 1).arrayBuffer())], [0, 1]);
	const replay = videoParts(new MediaCache(session), "mov", size, async () => { throw Error("offline"); });
	assert.equal((await replay.complete()).size, size);
});

test("video range rejects full responses, incorrect offsets and truncated data", async t => {
	browser();
	const parts = videoParts(new MediaCache(session), "bad", 8, async () => "url");
	const replies = [new Response("12345678"), new Response("12345678", {
		status: 206, headers: { "Content-Range": "bytes 1-8/9" },
	}), new Response("123", { status: 206 })];
	t.mock.method(globalThis, "fetch", async () => replies.shift());
	for (let i = 0; i < 3; i++) await assert.rejects(parts.read(0));
	assert.equal(replies.length, 0);
});
