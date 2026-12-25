import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const BASE = process.env.STRATCHAT_URL ?? "http://127.0.0.1:5173";
const WS_BASE = BASE.replace(/^http/, "ws");

let passed = 0;

async function test(name: string, fn: () => Promise<void>) {
	try {
		await fn();
		passed += 1;
		console.log(`  ✓ ${name}`);
	} catch (err) {
		console.error(`  ✗ ${name}`);
		throw err;
	}
}

async function api<T = unknown>(
	path: string,
	opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
	const headers: Record<string, string> = {};
	if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
	if (opts.body !== undefined) headers["Content-Type"] = "application/json";

	const res = await fetch(`${BASE}${path}`, {
		method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
		headers,
		body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
	});
	const text = await res.text();
	const data = text ? (JSON.parse(text) as T) : ({} as T);
	return { status: res.status, data };
}

async function loginEmail(email: string, platform = "macos") {
	const send = await api<{ sent: boolean; dev_code?: string }>("/api/v1/auth/email/send", {
		body: { email, language: "zh-Hans" },
	});
	assert.equal(send.status, 200, `email/send failed: ${JSON.stringify(send)}`);
	assert.equal(send.data.sent, true);
	const code = send.data.dev_code;
	assert.ok(code && /^\d{6}$/.test(code), "Expected dev_code in local dev mode");

	const verify = await api<{
		user: { user_id: string; email: string; display_name: string | null };
		needs_profile_setup: boolean;
		access_token: string;
		refresh_token: string;
		session_id: string;
		device_id: string;
	}>("/api/v1/auth/email/verify", {
		body: { email, code, platform, device_name: `Test ${platform}` },
	});
	assert.equal(verify.status, 200, `email/verify failed: ${JSON.stringify(verify)}`);
	return verify.data;
}

function openWs(path: string, token: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const sep = path.includes("?") ? "&" : "?";
		const ws = new WebSocket(`${WS_BASE}${path}${sep}token=${encodeURIComponent(token)}`);
		const timer = setTimeout(() => reject(new Error(`WS timeout: ${path}`)), 5000);
		ws.addEventListener("open", () => {
			clearTimeout(timer);
			resolve(ws);
		});
		ws.addEventListener("error", (e) => {
			clearTimeout(timer);
			reject(new Error(`WS error: ${String(e)}`));
		});
	});
}

function closeWs(ws: WebSocket): Promise<void> {
	return new Promise((resolve) => {
		if (ws.readyState === WebSocket.CLOSED) return resolve();
		ws.addEventListener("close", () => resolve(), { once: true });
		ws.close(1000);
	});
}

function waitForEvent<T = unknown>(
	ws: WebSocket,
	eventName: string,
	timeoutMs = 5000,
): Promise<{ event: string; payload: T }> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`Timed out waiting for WS event: ${eventName}`)),
			timeoutMs,
		);
		const onMsg = (ev: MessageEvent) => {
			if (typeof ev.data !== "string" || ev.data === "pong") return;
			const parsed = JSON.parse(ev.data) as { event: string; payload: T };
			if (parsed.event === eventName) {
				clearTimeout(timer);
				ws.removeEventListener("message", onMsg);
				resolve(parsed);
			}
		};
		ws.addEventListener("message", onMsg);
	});
}

async function main() {
	console.log(`Running StratChat V1 E2E against ${BASE}...\n`);
	const suffix = Date.now().toString(36);

	await test("GET /api/v1/health returns ok", async () => {
		const res = await api<{ ok: boolean }>("/api/v1/health");
		assert.equal(res.status, 200);
		assert.equal(res.data.ok, true);
	});

	let alice!: Awaited<ReturnType<typeof loginEmail>>;
	let bob!: Awaited<ReturnType<typeof loginEmail>>;

	await test("Email OTP login for Alice & Bob + nickname setup", async () => {
		alice = await loginEmail(`alice.${suffix}@example.com`, "macos");
		bob = await loginEmail(`bob.${suffix}@example.com`, "ios");
		assert.equal(alice.needs_profile_setup, true);
		assert.equal(alice.user.display_name, null);

		const p1 = await api<{ user: { display_name: string } }>("/api/v1/auth/profile", {
			method: "PATCH",
			token: alice.access_token,
			body: { display_name: " Alice " },
		});
		assert.equal(p1.status, 200);
		assert.equal(p1.data.user.display_name, "Alice");
		assert.ok(!("handle" in p1.data.user));
		const empty = await api("/api/v1/auth/profile", {
			method: "PATCH",
			token: bob.access_token,
			body: { display_name: "   " },
		});
		assert.equal(empty.status, 400);

		const dup = await api("/api/v1/auth/profile", {
			method: "PATCH",
			token: bob.access_token,
			body: { display_name: "Alice" },
		});
		assert.equal(dup.status, 200);

		const p2 = await api("/api/v1/auth/profile", {
			method: "PATCH",
			token: bob.access_token,
			body: { display_name: "Bob" },
		});
		assert.equal(p2.status, 200);
	});

	await test("Email OTP cooldown and throttling report remaining seconds", async () => {
		const email = `cooldown-${suffix}@example.com`;
		const send = () => api<{ cooldown_seconds: number; retry_after: number; code: string }>(
			"/api/v1/auth/email/send", { body: { email } },
		);
		const first = await send();
		assert.equal(first.status, 200);
		assert.equal(first.data.cooldown_seconds, 60);
		for (let attempt = 2; attempt <= 6; attempt++) {
			const blocked = await send();
			assert.equal(blocked.status, 429);
			assert.equal(blocked.data.code, attempt === 6 ? "rate_limited" : "cooldown_active");
			assert.ok(blocked.data.retry_after > 0 && blocked.data.retry_after <= 60);
		}
	});

	await test("Language options and stable error codes", async () => {
		const badEmail = await api<{ code: string }>("/api/v1/auth/email/send", {
			body: { email: "invalid", language: "zh-Hant" },
		});
		assert.equal(badEmail.status, 400);
		assert.equal(badEmail.data.code, "invalid_email");
		const badCode = await api<{ code: string }>("/api/v1/auth/email/verify", {
			body: { email: "unknown@example.com", code: "000000", platform: "ios" },
		});
		assert.equal(badCode.status, 400);
		assert.equal(badCode.data.code, "invalid_code");
		const unsupported = await api<{ code: string }>("/api/v1/auth/email/send", {
			body: { email: "example@example.com", language: "unknown" },
		});
		assert.equal(unsupported.data.code, "invalid_request");
	});

	await test("App Store review bypass email OTP works", async () => {
		const res = await api<{ access_token: string }>("/api/v1/auth/email/verify", {
			body: {
				email: "review@stratchat.app",
				code: "123456",
				platform: "ios",
			},
		});
		assert.equal(res.status, 200);
		assert.ok(res.data.access_token);
	});

	await test("Avatar upload, nickname edit, fresh login and avatar removal", async () => {
		const verify = () =>
			api<{
				access_token: string;
				user: { avatar_url: string; display_name: string };
			}>("/api/v1/auth/email/verify", {
				body: {
					email: "review@stratchat.app",
					code: "123456",
					platform: "ios",
				},
			});
		const token = (await verify()).data.access_token;
		const patch = (body: object) =>
			api<{ user: { avatar_url: string | null } }>("/api/v1/auth/profile", {
				token,
				method: "PATCH",
				body,
			});
		const image = readFileSync(new URL("./fixtures/avatar.jpg", import.meta.url));
		const prefix = "data:image/jpeg;base64,";
		assert.equal((await patch({ display_name: "Test", avatar_url: prefix + "YWJj" })).status, 400);
		const uploaded = await patch({
			display_name: "Test",
			avatar_url: prefix + image.toString("base64"),
		});
		assert.equal(uploaded.status, 200);
		const path = uploaded.data.user.avatar_url;
		assert.ok(path?.startsWith("/api/v1/media/avatars/"));
		const photo = await fetch(BASE + path);
		assert.equal(photo.headers.get("content-type"), "image/jpeg");
		assert.deepEqual(Buffer.from(await photo.arrayBuffer()), image);
		assert.equal((await patch({ display_name: "新昵称" })).data.user.avatar_url, path);
		const again = await verify();
		assert.equal(again.data.user.display_name, "新昵称");
		assert.equal(again.data.user.avatar_url, path);
		assert.equal((await patch({ display_name: "新昵称", avatar_url: null })).data.user.avatar_url, null);
	});

	await test("Refresh token rotates and invalidates old refresh token", async () => {
		const oldRefresh = alice.refresh_token;
		const r1 = await api<{ access_token: string; refresh_token: string }>("/api/v1/auth/refresh", {
			body: { refresh_token: oldRefresh },
		});
		assert.equal(r1.status, 200);
		assert.notEqual(r1.data.refresh_token, oldRefresh);
		alice.access_token = r1.data.access_token;
		alice.refresh_token = r1.data.refresh_token;

		const reuse = await api("/api/v1/auth/refresh", {
			body: { refresh_token: oldRefresh },
		});
		assert.equal(reuse.status, 401);
	});

	await test("APNs token registration works", async () => {
		const res = await api<{ ok: boolean }>("/api/v1/devices/apns", {
			method: "PUT",
			token: bob.access_token,
			body: {
				apns_token: "a".repeat(64),
				language: "zh-Hant",
				apns_env: "sandbox",
				device_name: "Bob's iPhone",
			},
		});
		assert.equal(res.status, 200);
		assert.equal(res.data.ok, true);
	});

	let dmConversationId = "";

	await test("Friend search, request, accept, and DM creation", async () => {
		const partial = await api<{ users: unknown[] }>(`/api/v1/friends/search?q=bob.${suffix}`, {
			token: alice.access_token,
		});
		assert.deepEqual(partial.data.users, []);
		const search = await api<{
			users: Array<{ user_id: string; email: string; display_name: string }>;
		}>(`/api/v1/friends/search?q=bob.${suffix}@example.com`, {
			token: alice.access_token,
		});
		assert.equal(search.status, 200);
		assert.equal(search.data.users.length, 1);
		assert.equal(search.data.users[0].email, bob.user.email);
		assert.equal(search.data.users[0].display_name, "Bob");

		// Non-friends cannot DM yet
		const blockedDm = await api("/api/v1/conversations/dm", {
			token: alice.access_token,
			body: { peer_user_id: bob.user.user_id },
		});
		assert.equal(blockedDm.status, 403);

		const req = await api<{ friendship_id: string; status: string }>("/api/v1/friends/requests", {
			token: alice.access_token,
			body: { email: `bob.${suffix}@example.com`, note: "Hi Bob!" },
		});
		assert.equal(req.status, 201);
		assert.equal(req.data.status, "pending");

		const acc = await api<{ status: string }>(`/api/v1/friends/requests/${req.data.friendship_id}/accept`, {
			method: "POST",
			token: bob.access_token,
		});
		assert.equal(acc.status, 200);
		assert.equal(acc.data.status, "accepted");

		const dm1 = await api<{ conversation_id: string; created: boolean }>("/api/v1/conversations/dm", {
			token: alice.access_token,
			body: { peer_user_id: bob.user.user_id },
		});
		assert.equal(dm1.status, 201);
		dmConversationId = dm1.data.conversation_id;

		const dm2 = await api<{ conversation_id: string; created: boolean }>("/api/v1/conversations/dm", {
			token: bob.access_token,
			body: { peer_user_id: alice.user.user_id },
		});
		assert.equal(dm2.status, 200);
		assert.equal(dm2.data.conversation_id, dmConversationId);
	});

	await test("Realtime ConversationDO + UserInboxDO messaging, idempotency & sync", async () => {
		const aliceWs = await openWs(`/api/v1/conversations/${dmConversationId}/ws`, alice.access_token);
		const bobWs = await openWs(`/api/v1/conversations/${dmConversationId}/ws`, bob.access_token);
		const bobInboxWs = await openWs("/api/v1/inbox/ws", bob.access_token);

		const bobConvPromise = waitForEvent<{
			seq: number;
			content: string;
			message_id: string;
		}>(bobWs, "message.created");
		const bobInboxPromise = waitForEvent<{ seq: number; content: string }>(bobInboxWs, "message.created");
		const aliceAckPromise = waitForEvent<{
			seq: number;
			client_msg_id: string;
			message_id: string;
		}>(aliceWs, "message.ack");

		const clientMsgId = `cmsg_${suffix}_1`;
		aliceWs.send(
			JSON.stringify({
				v: 1,
				event: "message.send",
				ts: Date.now(),
				payload: {
					client_msg_id: clientMsgId,
					content: "Hello Bob via DO WS!",
				},
			}),
		);

		const [ack, bobConvEvt, bobInboxEvt] = await Promise.all([
			aliceAckPromise,
			bobConvPromise,
			bobInboxPromise,
		]);
		assert.equal(ack.payload.seq, 1);
		assert.equal(bobConvEvt.payload.content, "Hello Bob via DO WS!");
		assert.equal(bobInboxEvt.payload.seq, 1);

		// Duplicate client_msg_id must be idempotent
		const dupAckPromise = waitForEvent<{ seq: number; message_id: string }>(aliceWs, "message.ack");
		aliceWs.send(
			JSON.stringify({
				v: 1,
				event: "message.send",
				ts: Date.now(),
				payload: {
					client_msg_id: clientMsgId,
					content: "Hello Bob via DO WS!",
				},
			}),
		);
		const dupAck = await dupAckPromise;
		assert.equal(dupAck.payload.seq, 1);
		assert.equal(dupAck.payload.message_id, ack.payload.message_id);

		// Incremental sync pull
		const syncPromise = waitForEvent<{
			latest_seq: number;
			messages: unknown[];
		}>(bobWs, "sync.batch");
		bobWs.send(
			JSON.stringify({
				v: 1,
				event: "sync.pull",
				ts: Date.now(),
				payload: { since_seq: 0, limit: 20 },
			}),
		);
		const synced = await syncPromise;
		assert.equal(synced.payload.latest_seq, 1);
		assert.equal(synced.payload.messages.length, 1);

		aliceWs.close();
		bobWs.close();
		bobInboxWs.close();
	});

	let groupId = "";
	await test("Group chat creation, REST message send & read cursor", async () => {
		const grp = await api<{ conversation_id: string; member_count: number }>("/api/v1/conversations/groups", {
			token: alice.access_token,
			body: { title: "Core Team", member_user_ids: [bob.user.user_id] },
		});
		assert.equal(grp.status, 201);
		groupId = grp.data.conversation_id;
		assert.equal(grp.data.member_count, 2);

		const send = await api<{ message: { seq: number } }>(
			`/api/v1/conversations/${grp.data.conversation_id}/messages`,
			{
				token: bob.access_token,
				body: {
					client_msg_id: `grp_${suffix}_1`,
					content: "Welcome to group!",
				},
			},
		);
		assert.equal(send.status, 201);
		assert.equal(send.data.message.seq, 1);

		const read = await api<{ last_read_seq: number }>(
			`/api/v1/conversations/${grp.data.conversation_id}/read`,
			{ token: alice.access_token, body: { last_read_seq: 1 } },
		);
		assert.equal(read.status, 200);
		assert.equal(read.data.last_read_seq, 1);
	});

	await test("Inbox previews, monotonic read receipts and member names", async () => {
		const read = await api<{ last_read_seq: number }>(`/api/v1/conversations/${groupId}/read`, {
			token: alice.access_token,
			body: { last_read_seq: 0 },
		});
		assert.equal(read.data.last_read_seq, 1);
		const list = await api<{
			conversations: Array<{
				conversation_id: string;
				last_preview: string;
				unread_count: number;
			}>;
		}>("/api/v1/conversations", { token: alice.access_token });
		const chat = list.data.conversations.find((c) => c.conversation_id === groupId);
		assert.equal(chat?.last_preview, "Welcome to group!");
		assert.equal(chat.unread_count, 0);
	});

	await test("Group messages reach both inbox connections and sync after disconnect", async () => {
		const path = `/api/v1/conversations/${groupId}/messages`;
		const send = (n: number) => api<{ message: { seq: number; content: string } }>(path, {
			token: bob.access_token,
			body: { client_msg_id: `grp_${suffix}_${n}`, content: `Group message ${n}` },
		});
		const first = await openWs("/api/v1/inbox/ws", alice.access_token);
		const second = await openWs("/api/v1/inbox/ws", alice.access_token);
		try {
			const events = [first, second].map((ws) =>
				waitForEvent<{ seq: number; content: string }>(ws, "message.created"),
			);
			const [sent, ...received] = await Promise.all([send(2), ...events] as const);
			assert.equal(sent.status, 201);
			for (const event of received) assert.deepEqual(event.payload, sent.data.message);

			await closeWs(first);
			const [next, remaining] = await Promise.all([send(3), waitForEvent(second, "message.created")]);
			assert.deepEqual(remaining.payload, next.data.message);
		} finally {
			await Promise.all([first, second].map(closeWs));
		}

		const offline = await send(4);
		assert.equal(offline.status, 201);
		const sync = await api<{ messages: unknown[] }>(`${path}?since_seq=3`, { token: alice.access_token });
		assert.equal(sync.status, 200);
		assert.deepEqual(sync.data.messages, [offline.data.message]);

		const reconnected = await openWs("/api/v1/inbox/ws", alice.access_token);
		try {
			const [next, live] = await Promise.all([send(5), waitForEvent(reconnected, "message.created")]);
			assert.deepEqual(live.payload, next.data.message);
		} finally {
			await closeWs(reconnected);
		}
	});

	await test("Latest and older pages are ordered, exclusive and compatible with delta sync", async () => {
		const page = (cursor: string) => api<{ messages: { seq: number }[]; latest_seq: number }>(
			`/api/v1/conversations/${groupId}/messages?limit=2&${cursor}`, { token: alice.access_token },
		);
		const latest = await page("before_seq=latest");
		assert.equal(latest.data.latest_seq, 5);
		assert.deepEqual(latest.data.messages.map(m => m.seq), [4, 5]);
		assert.deepEqual((await page("before_seq=4")).data.messages.map(m => m.seq), [2, 3]);
		assert.deepEqual((await page("before_seq=2")).data.messages.map(m => m.seq), [1]);
		assert.deepEqual((await page("before_seq=1")).data.messages, []);
		assert.deepEqual((await page("since_seq=2")).data.messages.map(m => m.seq), [3, 4]);
		assert.equal((await page("before_seq=2&since_seq=1")).status, 400);
		assert.equal((await page("before_seq=-1")).status, 400);
	});

	await test("Remove a conversation only for me, restore it, and resurface on new messages", async () => {
		const token = alice.access_token;
		const group = await api<{ conversation_id: string }>("/api/v1/conversations/groups", {
			token,
			body: { title: "Visibility", member_user_ids: [bob.user.user_id] },
		});
		assert.equal(group.status, 201);
		const id = group.data.conversation_id;
		const path = `/api/v1/conversations/${id}`;
		const toggle = (hidden: boolean, through_seq?: number) =>
			api(path + "/visibility", { token, body: { hidden, through_seq } });
		const get = async (token: string) => {
			const list = await api<{
				conversations: Array<{
					conversation_id: string;
					is_hidden: boolean;
					unread_count: number;
				}>;
			}>("/api/v1/conversations", { token });
			const item = list.data.conversations.find((c) => c.conversation_id === id);
			assert.ok(item);
			return item;
		};
		const send = (n: number) =>
			api(path + "/messages", {
				token: bob.access_token,
				body: { content: "hello " + n, client_msg_id: `hide_${suffix}_${n}` },
			});
		const inbox = await openWs("/api/v1/inbox/ws", token);
		try {
			const event = waitForEvent<{ conversation_id: string }>(inbox, "conversation.visibility");
			assert.equal((await toggle(true, 0)).status, 200);
			assert.equal((await event).payload.conversation_id, id);
			assert.equal((await get(token)).is_hidden, true);
			assert.equal((await get(bob.access_token)).is_hidden, false);
			assert.equal((await toggle(false)).status, 200);
			assert.equal((await get(token)).is_hidden, false);
			assert.equal((await send(1)).status, 201);
			assert.equal((await toggle(true, 0)).status, 409);
			assert.equal((await toggle(true, 1)).status, 200);
			assert.equal((await get(token)).unread_count, 0);
			const history = await api<{ messages: unknown[] }>(path + "/messages", {
				token,
			});
			assert.equal(history.data.messages.length, 1);
			assert.equal((await send(2)).status, 201);
			const visible = await get(token);
			assert.equal(visible.is_hidden, false);
			assert.equal(visible.unread_count, 1);
			assert.equal((await toggle(true, 1)).status, 409);
		} finally {
			inbox.close();
		}
	});

	const fetchMedia = (url: string, init?: RequestInit) => {
		const base = new URL(BASE);
		if (["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
			assert.equal(new URL(url).origin, base.origin, "Local media URL must target the test Worker");
			return fetch(url, { ...init, redirect: "error" });
		}
		return fetch(url, init);
	};

	await test("R2 preview is separate, size limited and verified before delivery", async () => {
		const token = alice.access_token;
		const jpeg = readFileSync(new URL("./fixtures/avatar.jpg", import.meta.url));
		const video = "video bytes";
		const body = { conversation_id: groupId, size: video.length, name: "clip.mp4", thumbnail_size: jpeg.length };
		const path = "/api/v1/media/upload";
		assert.equal((await api(path, { token, body: { ...body, thumbnail_size: 98305 } })).status, 400);
		type Target = { key: string; url: string; size: number };
		const sign = await api<Target & { thumbnail: Target }>(path, { token, body });
		assert.equal(sign.status, 200);
		const { key, url, thumbnail } = sign.data;
		assert.equal(thumbnail.key, key + ".thumb.jpg");
		assert.equal(thumbnail.size, jpeg.length);
		assert.ok((await fetchMedia(url, { method: "PUT", body: video })).ok);
		const send = async (preview: { key: string; size: number }) =>
			(await api("/api/v1/conversations/" + groupId + "/messages", {
				token, body: {
					client_msg_id: "preview_" + crypto.randomUUID(), type: "media", content: body.name,
					metadata_json: JSON.stringify({ key, name: body.name, size: body.size, duration: 2, thumbnail: preview }),
				},
			})).status;
		const preview = { key: thumbnail.key, size: jpeg.length };
		assert.equal(await send(preview), 400);
		assert.ok((await fetchMedia(thumbnail.url, { method: "PUT", body: jpeg })).ok);
		assert.equal(await send({ key, size: video.length }), 400);
		assert.equal(await send({ ...preview, size: jpeg.length + 1 }), 400);
		assert.equal(await send(preview), 201);
		const link = await api<{ url: string }>("/api/v1/media/download", {
			token: bob.access_token, body: { key: thumbnail.key },
		});
		assert.equal(link.status, 200);
		assert.deepEqual(Buffer.from(await (await fetchMedia(link.data.url)).arrayBuffer()), jpeg);
	});

	await test("R2 direct transfer, attachment delivery and private download", async () => {
		const token = alice.access_token;
		const payload = "StratChat test";
		const sign = await api<{ url: string; key: string }>("/api/v1/media/upload", {
			token,
			body: {
				conversation_id: groupId,
				name: "test.txt",
				size: payload.length,
			},
		});
		assert.equal(sign.status, 200);
		const uploaded = await fetchMedia(sign.data.url, {
			method: "PUT",
			body: payload,
		});
		assert.ok(uploaded.ok, `Attachment upload returned HTTP ${uploaded.status}`);
		const file = { key: sign.data.key, name: "test.txt", size: payload.length };
		const sent = await api(`/api/v1/conversations/${groupId}/messages`, {
			token,
			body: {
				client_msg_id: "media_" + suffix,
				type: "media",
				content: file.name,
				metadata_json: JSON.stringify(file),
			},
		});
		assert.equal(sent.status, 201);
		const link = await api<{ url: string }>("/api/v1/media/download", {
			token: bob.access_token,
			body: { key: file.key },
		});
		assert.equal(link.status, 200);
		const downloaded = await fetchMedia(link.data.url);
		assert.equal(downloaded.status, 200);
		assert.equal(await downloaded.text(), payload);
		for (const [range, start, end] of [["0-1", 0, 1], ["4-", 4, 13], ["-3", 11, 13], ["9-99", 9, 13]] as const) {
			const part = await fetchMedia(link.data.url, { headers: { Range: "bytes=" + range } });
			assert.equal(part.status, 206);
			assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/${payload.length}`);
			assert.equal(await part.text(), payload.slice(start, end + 1));
		}
		const invalid = await fetchMedia(link.data.url, { headers: { Range: "bytes=99-" } });
		assert.equal(invalid.status, 416);
		assert.equal(invalid.headers.get("content-range"), "bytes */" + payload.length);
		assert.equal((await api("/api/v1/media/download", { body: { key: file.key } })).status, 401);
		assert.equal(
			(
				await api("/api/v1/media/upload", {
					token,
					body: {
						conversation_id: groupId,
						name: "test.txt",
						size: 52_428_801,
					},
				})
			).status,
			400,
		);
	});

	await test("Group membership gates history and repeated invitations are idempotent", async () => {
		const token = alice.access_token;
		const created = await api<{ conversation_id: string }>("/api/v1/conversations/groups", {
			token,
			body: { title: "Invitation", member_user_ids: [] },
		});
		assert.equal(created.status, 201);
		const path = "/api/v1/conversations/" + created.data.conversation_id;
		const history = () => api(path + "/messages", { token: bob.access_token });
		assert.equal((await history()).status, 403);
		for (let i = 0; i < 2; i++) {
			const invite = await api(path + "/members", {
				token,
				body: { member_user_ids: [bob.user.user_id] },
			});
			assert.equal(invite.status, 200);
		}
		assert.equal((await history()).status, 200);
		const invalid = await api(path + "/messages", {
			token,
			body: {
				type: "unknown_card",
				content: "Unsupported",
				client_msg_id: "invalid_" + suffix,
			},
		});
		assert.equal(invalid.status, 400);
		const sent = await api<{ message: { seq: number } }>(path + "/messages", {
			token,
			body: {
				content: "@bob hello",
				client_msg_id: "mention_" + suffix,
			},
		});
		assert.deepEqual(Object.keys(sent.data), ["message"]);
		assert.equal(sent.data.message.seq, 1);
	});

	await test("Logout revokes session immediately", async () => {
		const inbox = await openWs("/api/v1/inbox/ws", alice.access_token);
		const { default: Socket } = await import("ws");
		const chat = new Socket(`${WS_BASE}/api/v1/conversations/${groupId}/ws`, {
			headers: { Authorization: `Bearer ${alice.access_token}` },
		});
		await new Promise<void>((resolve, reject) => {
			chat.once("open", resolve);
			chat.once("error", reject);
		});
		const revoked = waitForEvent(inbox, "session.revoked");
		// Local Wrangler can take up to 30s to finish the close handshake.
		const closing = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("旧会话未及时停止接收消息")), 3000);
			const check = () => {
				if (chat.readyState === Socket.OPEN) {
					setTimeout(check, 50);
					return;
				}
				clearTimeout(timer);
				resolve();
			};
			check();
		});
		const closed = new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("旧会话连接未断开")), 36000);
			chat.addEventListener("close", (e) => {
				clearTimeout(timer);
				resolve(e.code);
			});
		});
		const lo = await api<{ logged_out: boolean }>("/api/v1/auth/logout", {
			method: "POST",
			token: alice.access_token,
		});
		assert.equal(lo.status, 200);
		assert.equal(lo.data.logged_out, true);
		await Promise.all([revoked, closing]);
		assert.equal(await closed, 4401);

		const me = await api("/api/v1/auth/me", { token: alice.access_token });
		assert.equal(me.status, 401);
	});

	console.log(`\nAll ${passed} E2E checks passed!`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
