import assert from "node:assert/strict";
import test from "node:test";
import type { Message, Conversation } from "../src/react-app/models.ts";
import { applyRead, applyMessage, mergeMessages, retryDelay, HistoryCache, historyQuery, clearHistoryCache } from "../src/react-app/chatSync.ts";

const chat = { conversation_id: "a", latest_seq: 8, last_read_seq: 1, is_hidden: true, unread_count: 0, updated_at: 1 } as Conversation;
const msg = (seq: number): Message => ({
	conversation_id: "a", seq, message_id: "id" + seq, client_msg_id: "c" + seq, created_at: seq,
	sender_id: "other", sender_type: "user", type: "text", content: "message " + seq,
});

test("live frames move a hidden chat up and ignore stale or duplicate frames", () => {
	const rows = applyMessage([{ ...chat, conversation_id: "b" }, chat], msg(9), "me");
	assert.equal(rows[0].conversation_id, "a");
	assert.equal(rows[0].unread_count, 1);
	assert.equal(rows[0].is_hidden, false);
	assert.equal(applyMessage(rows, msg(10), "me")[0].unread_count, 2);
	assert.equal(applyMessage(rows, msg(9), "me"), rows);
	assert.equal(applyMessage(rows, msg(7), "me"), rows);
	assert.equal(applyMessage(rows, { ...msg(10), sender_id: "me" }, "me")[0].unread_count, 0);
});

test("read receipts never roll back or hide a newer unread message", () => {
	const rows = applyMessage([{ ...chat, is_hidden: false }], msg(10), "me");
	const read = applyRead(rows, "a", 9);
	assert.equal(read[0].unread_count, 1);
	assert.deepEqual(applyRead(read, "a", 2), read);
	assert.equal(applyRead(read, "a", 10)[0].unread_count, 0);
});

test("history, optimistic send, socket echo and HTTP acknowledgement reconcile", () => {
	const pending = { ...msg(0), client_msg_id: "c4" };
	const rows = mergeMessages([msg(3), pending], [msg(1), msg(2), msg(3), msg(4)]);
	assert.deepEqual(rows.map(m => m.seq), [1, 2, 3, 4]);
	assert.deepEqual(mergeMessages(rows, [pending, msg(4)]), rows);
});

test("reconnect delay has jitter and a bounded exponential backoff", () => {
	for (const n of [0, 1, 2, 3, 4, 5, 1000]) {
		const delay = retryDelay(n);
		const cap = Math.min(30000, 1000 * 2 ** n);
		assert.ok(delay >= cap * 0.75 && delay <= cap);
	}
});

test("history skips current caches and requests only missing data", () => {
	assert.equal(historyQuery(0, 0), null);
	assert.equal(historyQuery(105, 105), null);
	assert.equal(historyQuery(105, 108), "since_seq=105&limit=200");
	assert.equal(historyQuery(105), "since_seq=105&limit=200");
	assert.equal(historyQuery(105, 155), "before_seq=latest&limit=50");
	assert.equal(historyQuery(0, 3), "before_seq=latest&limit=50");
	assert.equal(historyQuery(105, 105, 56), "before_seq=56&limit=50");
});

test("a gap cannot move the cache cursor past missing messages", () => {
	const cache = new HistoryCache("me", "s");
	cache.put("a", [msg(9)]);
	assert.deepEqual(cache.read("a"), []);
	cache.put("a", [msg(1), msg(2)], true);
	cache.put("a", [msg(4)]);
	assert.equal(cache.read("a").at(-1)?.seq, 2);
	cache.put("a", [msg(3), msg(4)]);
	cache.put("a", [msg(4)]);
	cache.put("a", [msg(0)]);
	assert.deepEqual(cache.read("a").map(m => m.seq), [1, 2, 3, 4]);
	cache.put("a", Array.from({ length: 50 }, (_, i) => msg(100 + i)), true);
	assert.equal(cache.read("a")[0].seq, 100);
	assert.equal(cache.read("a").at(-1)?.seq, 149);
});

test("tab history survives reload, isolates sessions, bounds size and clears at logout", () => {
	const data = new Map<string, string>([["unrelated", "keep"]]);
	const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
		get length() { return data.size; },
		key: (i: number) => [...data.keys()][i],
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => data.set(k, v),
		removeItem: (k: string) => data.delete(k),
	}});
	try {
		const cache = new HistoryCache("me", "s1");
		cache.put("a", Array.from({ length: 150 }, (_, i) => msg(i + 1)), true);
		const reloaded = new HistoryCache("me", "s1").read("a");
		assert.equal(reloaded.length, 100);
		assert.equal(reloaded.at(-1)?.seq, 150);
		assert.deepEqual(new HistoryCache("me", "s2").read("a"), []);
		assert.deepEqual(new HistoryCache("other", "s1").read("a"), []);
		for (let n = 0; n < 20; n++) cache.put(String(n), [{ ...msg(1), conversation_id: String(n) }]);
		assert.deepEqual(cache.read("a"), []);
		clearHistoryCache();
		assert.deepEqual([...data.keys()], ["unrelated"]);
	} finally {
		if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
	}
});
