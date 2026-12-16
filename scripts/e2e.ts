import { createServer } from "node:http";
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
		body: { email },
	});
	assert.equal(send.status, 200, `email/send failed: ${JSON.stringify(send)}`);
	assert.equal(send.data.sent, true);
	const code = send.data.dev_code;
	assert.ok(code && /^\d{6}$/.test(code), "Expected dev_code in local dev mode");

	const verify = await api<{
		user: { user_id: string; email: string; handle: string | null };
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

	await test("Email OTP login for Alice & Bob + profile handle setup", async () => {
		alice = await loginEmail(`alice.${suffix}@example.com`, "macos");
		bob = await loginEmail(`bob.${suffix}@example.com`, "ios");
		assert.equal(alice.needs_profile_setup, true);

		const p1 = await api<{ user: { handle: string } }>("/api/v1/auth/profile", {
			method: "PATCH",
			token: alice.access_token,
			body: { handle: `alice_${suffix}`, display_name: "Alice" },
		});
		assert.equal(p1.status, 200);
		assert.equal(p1.data.user.handle, `alice_${suffix}`);

		const dup = await api("/api/v1/auth/profile", {
			method: "PATCH",
			token: bob.access_token,
			body: { handle: `alice_${suffix}` },
		});
		assert.equal(dup.status, 409);

		const p2 = await api("/api/v1/auth/profile", {
			method: "PATCH",
			token: bob.access_token,
			body: { handle: `bob_${suffix}`, display_name: "Bob" },
		});
		assert.equal(p2.status, 200);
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
				apns_env: "sandbox",
				device_name: "Bob's iPhone",
			},
		});
		assert.equal(res.status, 200);
		assert.equal(res.data.ok, true);
	});

	let dmConversationId = "";

	await test("Friend search, request, accept, and DM creation", async () => {
		const search = await api<{ users: Array<{ user_id: string; handle: string }> }>(
			`/api/v1/friends/search?q=bob_${suffix}`,
			{ token: alice.access_token },
		);
		assert.equal(search.status, 200);
		assert.equal(search.data.users.length, 1);

		// Non-friends cannot DM yet
		const blockedDm = await api("/api/v1/conversations/dm", {
			token: alice.access_token,
			body: { peer_user_id: bob.user.user_id },
		});
		assert.equal(blockedDm.status, 403);

		const req = await api<{ friendship_id: string; status: string }>("/api/v1/friends/requests", {
			token: alice.access_token,
			body: { handle: `bob_${suffix}`, note: "Hi Bob!" },
		});
		assert.equal(req.status, 201);
		assert.equal(req.data.status, "pending");

		const acc = await api<{ status: string }>(
			`/api/v1/friends/requests/${req.data.friendship_id}/accept`,
			{ method: "POST", token: bob.access_token },
		);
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

		const bobConvPromise = waitForEvent<{ seq: number; content: string; message_id: string }>(
			bobWs,
			"message.created",
		);
		const bobInboxPromise = waitForEvent<{ seq: number; content: string }>(
			bobInboxWs,
			"message.created",
		);
		const aliceAckPromise = waitForEvent<{ seq: number; client_msg_id: string; message_id: string }>(
			aliceWs,
			"message.ack",
		);

		const clientMsgId = `cmsg_${suffix}_1`;
		aliceWs.send(
			JSON.stringify({
				v: 1,
				event: "message.send",
				ts: Date.now(),
				payload: { client_msg_id: clientMsgId, content: "Hello Bob via DO WS!" },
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
				payload: { client_msg_id: clientMsgId, content: "Hello Bob via DO WS!" },
			}),
		);
		const dupAck = await dupAckPromise;
		assert.equal(dupAck.payload.seq, 1);
		assert.equal(dupAck.payload.message_id, ack.payload.message_id);

		// Incremental sync pull
		const syncPromise = waitForEvent<{ latest_seq: number; messages: unknown[] }>(bobWs, "sync.batch");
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
		const grp = await api<{ conversation_id: string; member_count: number }>(
			"/api/v1/conversations/groups",
			{
				token: alice.access_token,
				body: { title: "Core Team", member_user_ids: [bob.user.user_id] },
			},
		);
		assert.equal(grp.status, 201);
		groupId = grp.data.conversation_id;
		assert.equal(grp.data.member_count, 2);

		const send = await api<{ message: { seq: number } }>(
			`/api/v1/conversations/${grp.data.conversation_id}/messages`,
			{
				token: bob.access_token,
				body: { client_msg_id: `grp_${suffix}_1`, content: "Welcome to group!" },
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
			conversations: Array<{ conversation_id: string; last_preview: string; unread_count: number }>;
		}>("/api/v1/conversations", { token: alice.access_token });
		const chat = list.data.conversations.find((c) => c.conversation_id === groupId);
		assert.equal(chat?.last_preview, "Welcome to group!");
		assert.equal(chat.unread_count, 0);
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
				conversations: Array<{ conversation_id: string; is_hidden: boolean; unread_count: number }>;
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
			const history = await api<{ messages: unknown[] }>(path + "/messages", { token });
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

	await test("R2 direct transfer, attachment delivery and private download", async () => {
		const token = alice.access_token;
		const payload = "StratChat test";
		const sign = await api<{ url: string; key: string }>("/api/v1/media/upload", {
			token,
			body: { conversation_id: groupId, name: "test.txt", size: payload.length },
		});
		assert.equal(sign.status, 200);
		const uploaded = await fetch(sign.data.url, { method: "PUT", body: payload });
		assert.ok(uploaded.ok);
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
		assert.equal(await (await fetch(link.data.url)).text(), payload);
		assert.equal((await api("/api/v1/media/download", { body: { key: file.key } })).status, 401);
		assert.equal(
			(
				await api("/api/v1/media/upload", {
					token,
					body: { conversation_id: groupId, name: "test.txt", size: 52_428_801 },
				})
			).status,
			400,
		);
	});

	await test("M2 Local Harness A2A-over-WS tunnel, owner approval resume, artifact & cancel", async () => {
		// 1. Register local_harness agent
		const created = await api<{ agent: { agent_id: string; slug: string } }>("/api/v1/agents", {
			token: alice.access_token,
			body: {
				slug: `mac_coder_${suffix}`,
				name: "Alice Mac Coder",
				description: "Local coding assistant",
				transport_type: "local_harness",
				access_mode: "private",
			},
		});
		assert.equal(created.status, 201);
		const agentId = created.data.agent.agent_id;

		// 2. Connect reverse A2A-over-WS tunnel
		const harnessWs = await openWs(`/api/v1/agents/${agentId}/harness/ws`, alice.access_token);

		const waitFrame = <T = Record<string, unknown>>(
			predicate: (f: Record<string, unknown>) => boolean,
		): Promise<T> =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Timed out waiting for harness frame")), 5000);
				const onMsg = (ev: MessageEvent) => {
					if (typeof ev.data !== "string" || ev.data === "pong") return;
					const parsed = JSON.parse(ev.data) as Record<string, unknown>;
					if (predicate(parsed)) {
						clearTimeout(timer);
						harnessWs.removeEventListener("message", onMsg);
						resolve(parsed as T);
					}
				};
				harnessWs.addEventListener("message", onMsg);
			});

		const regAck = waitFrame((f) => f.frame === "tunnel.registered");
		harnessWs.send(
			JSON.stringify({
				frame: "tunnel.register",
				ts: Date.now(),
				device_id: alice.device_id,
				agents: [
					{
						agent_id: agentId,
						profiles: ["owner", "guest_readonly"],
						agent_card: {
							name: "Alice Mac Coder",
							capabilities: { streaming: true },
							skills: [{ id: "review", name: "Code Review" }],
						},
					},
				],
			}),
		);
		await regAck;

		const listed = await api<{ agents: Array<{ agent_id: string; online: boolean }> }>(
			"/api/v1/agents",
			{ token: alice.access_token },
		);
		const found = listed.data.agents.find((a) => a.agent_id === agentId);
		assert.equal(found?.online, true);

		// 3. Open dm_agent and send prompt
		const dm = await api<{ conversation_id: string }>("/api/v1/conversations/agent-dm", {
			token: alice.access_token,
			body: { agent_id: agentId },
		});
		assert.equal(dm.status, 201);
		const convId = dm.data.conversation_id;
		await test("Independent Agent thread leaves the default DM unchanged", async () => {
			const endpoint = "/api/v1/conversations/agent-dm";
			const next = await api<{ conversation_id: string }>(endpoint, {
				token: alice.access_token,
				body: { agent_id: agentId, new_thread: true },
			});
			assert.equal(next.status, 201);
			assert.notEqual(next.data.conversation_id, convId);
			const original = await api<{ conversation_id: string }>(endpoint, {
				token: alice.access_token,
				body: { agent_id: agentId },
			});
			assert.equal(original.data.conversation_id, convId);
		});

		const dispatchPromise = waitFrame<{
			frame: string;
			a2a: { method: string; params: { id: string } };
		}>((f) => f.frame === "tunnel.a2a_frame");

		const sent = await api<{ task?: { task_id: string; status: string } }>(
			`/api/v1/conversations/${convId}/messages`,
			{
				token: alice.access_token,
				body: {
					client_msg_id: `agt_msg_${suffix}_1`,
					content: "Analyze logs and produce report",
				},
			},
		);
		assert.equal(sent.status, 201);
		assert.ok(sent.data.task?.task_id);
		const taskId = sent.data.task.task_id;

		const dispatched = await dispatchPromise;
		assert.equal(dispatched.a2a.method, "message/stream");
		assert.equal(dispatched.a2a.params.id, taskId);

		// 4. Harness emits input-required (owner_approval) -> owner resumes -> harness completes with artifact
		harnessWs.send(
			JSON.stringify({
				frame: "tunnel.a2a_frame",
				agent_id: agentId,
				trace_id: "trc_1",
				a2a: {
					jsonrpc: "2.0",
					id: taskId,
					result: {
						kind: "status-update",
						taskId,
						status: {
							state: "input-required",
							message: {
								role: "agent",
								parts: [{ kind: "text", text: "Allow running git diff?" }],
							},
						},
						final: false,
						metadata: {
							stratchat: {
								input_target: "owner_approval",
								approval_action: "shell_exec",
							},
						},
					},
				},
			}),
		);

		// Wait briefly for DO processing then resume
		await new Promise((r) => setTimeout(r, 150));
		const resumeFramePromise = waitFrame<{ a2a: { method: string } }>(
			(f) => f.frame === "tunnel.a2a_frame",
		);
		const resumed = await api<{ status: string }>(`/api/v1/tasks/${taskId}/resume`, {
			token: alice.access_token,
			body: { approved: true },
		});
		assert.equal(resumed.status, 200);
		assert.equal(resumed.data.status, "working");
		await resumeFramePromise;

		harnessWs.send(
			JSON.stringify({
				frame: "tunnel.a2a_frame",
				agent_id: agentId,
				trace_id: "trc_2",
				a2a: {
					jsonrpc: "2.0",
					id: taskId,
					result: {
						kind: "artifact-update",
						taskId,
						artifact: {
							artifactId: "art_report_1",
							name: "analysis.md",
							parts: [{ kind: "text", text: "# Report\nNo critical errors." }],
						},
					},
				},
			}),
		);
		harnessWs.send(
			JSON.stringify({
				frame: "tunnel.a2a_frame",
				agent_id: agentId,
				trace_id: "trc_3",
				a2a: {
					jsonrpc: "2.0",
					id: taskId,
					result: {
						kind: "status-update",
						taskId,
						status: {
							state: "completed",
							message: {
								role: "agent",
								parts: [{ kind: "text", text: "Analysis complete: zero errors." }],
							},
						},
						final: true,
						metadata: {
							stratchat: { usage: { input_tokens: 420, output_tokens: 180 } },
						},
					},
				},
			}),
		);

		await new Promise((r) => setTimeout(r, 200));
		const taskRes = await api<{
			task: { status: string; result_summary: string; artifacts: unknown[] };
		}>(`/api/v1/tasks/${taskId}`, { token: alice.access_token });
		assert.equal(taskRes.status, 200);
		assert.equal(taskRes.data.task.status, "completed");
		assert.equal(taskRes.data.task.artifacts.length, 1);

		const history = await api<{ messages: Array<{ type: string; content: string }> }>(
			`/api/v1/conversations/${convId}/messages`,
			{ token: alice.access_token },
		);
		assert.ok(history.data.messages.some((m) => m.type === "task_card"));
		assert.ok(
			history.data.messages.some(
				(m) => m.type === "markdown" && m.content.includes("Analysis complete"),
			),
		);

		await test("Task history, idempotent dispatch and signed webhook boundary", async () => {
			const token = alice.access_token;
			const duplicate = await api<{ task?: unknown }>(`/api/v1/conversations/${convId}/messages`, {
				token,
				body: { client_msg_id: `agt_msg_${suffix}_1`, content: "Analyze logs and produce report" },
			});
			assert.equal(duplicate.data.task, undefined);
			const list = await api<{ tasks: Array<{ task_id: string; status: string }> }>("/api/v1/tasks", {
				token,
			});
			assert.equal(list.data.tasks.length, 1);
			assert.equal(list.data.tasks[0].task_id, taskId);
			const detail = await api<{ task: { steps: Array<{ status: string }> } }>(
				`/api/v1/tasks/${taskId}`,
				{ token },
			);
			assert.equal(detail.data.task.steps.at(-1)?.status, "completed");
			assert.equal((await api(`/api/v1/tasks/${taskId}`, { token: bob.access_token })).status, 403);
			assert.equal(
				(await api(`/api/v1/a2a/webhook/${agentId}/${taskId}`, { body: { kind: "status-update" } }))
					.status,
				403,
			);
		});

		// 5. Cancel task test
		const sent2 = await api<{ task?: { task_id: string } }>(`/api/v1/conversations/${convId}/messages`, {
			token: alice.access_token,
			body: { client_msg_id: `agt_msg_${suffix}_2`, content: "Long job to cancel" },
		});
		const cancelId = sent2.data.task!.task_id;
		const cancelFramePromise = waitFrame<{ a2a: { method: string } }>(
			(f) => f.frame === "tunnel.a2a_frame" && (f.a2a as { method?: string })?.method === "tasks/cancel",
		);
		const canceled = await api<{ status: string }>(`/api/v1/tasks/${cancelId}/cancel`, {
			method: "POST",
			token: alice.access_token,
		});
		assert.equal(canceled.status, 200);
		assert.equal(canceled.data.status, "canceled");
		await cancelFramePromise;

		// 6. M3 Share link, public OG landing page, AASA, in-chat agent_card, per-grantee quota, usage & revoke
		const linkRes = await api<{
			link: { link_id: string; slug: string; token: string; url: string };
		}>(`/api/v1/agents/${agentId}/share-links`, {
			token: alice.access_token,
			body: {
				auto_approve: true,
				daily_requests: 1,
				max_concurrent: 1,
				max_claims: 1,
			},
		});
		assert.equal(linkRes.status, 201);
		const { link_id, slug: linkSlug, token: linkToken } = linkRes.data.link;

		// Verify Apple Universal Links AASA & public /a/:slug SSR OpenGraph HTML
		const aasaRes = await api<{ applinks: { details: unknown[] } }>(
			"/.well-known/apple-app-site-association",
		);
		assert.equal(aasaRes.status, 200);
		assert.ok(aasaRes.data.applinks.details.length > 0);

		const ogHtml = await fetch(`${BASE}/a/${linkSlug}?t=${linkToken}`);
		assert.equal(ogHtml.status, 200);
		const htmlText = await ogHtml.text();
		assert.ok(htmlText.includes("og:title") && htmlText.includes("Alice Mac Coder"));

		const pubRes = await api<{
			agent: { agent_id: string; share_link: { token_valid: boolean; active: boolean } };
		}>(`/api/v1/public/agents/${linkSlug}?t=${linkToken}`);
		assert.equal(pubRes.status, 200);
		assert.equal(pubRes.data.agent.share_link.token_valid, true);

		// Share Agent Card into Alice <-> Bob DM
		const cardShare = await api<{ message: { type: string } }>(
			`/api/v1/conversations/${dmConversationId}/share-agent`,
			{
				token: alice.access_token,
				body: { agent_id: agentId, share_url: linkRes.data.link.url },
			},
		);
		assert.equal(cardShare.status, 201);
		assert.equal(cardShare.data.message.type, "agent_card");

		// Bob claims auto-approve share link (quota = 1/day)
		const claim = await api<{ grant_id: string; status: string }>(
			`/api/v1/agents/${agentId}/grants/request`,
			{
				token: bob.access_token,
				body: { share_token: linkToken, note: "Trying your coder agent" },
			},
		);
		assert.equal(claim.status, 201);
		assert.equal(claim.data.status, "active");
		const bobGrantId = claim.data.grant_id;

		// Bob opens dm_agent with Alice's Agent and uses his 1 daily quota unit
		const bobAgentDm = await api<{ conversation_id: string }>("/api/v1/conversations/agent-dm", {
			token: bob.access_token,
			body: { agent_id: agentId },
		});
		assert.equal(bobAgentDm.status, 201);

		const bobTask1 = await api<{ task?: { task_id: string } }>(
			`/api/v1/conversations/${bobAgentDm.data.conversation_id}/messages`,
			{
				token: bob.access_token,
				body: { client_msg_id: `bob_agt_${suffix}_1`, content: "First allowed call" },
			},
		);
		assert.equal(bobTask1.status, 201);
		assert.ok(bobTask1.data.task?.task_id);

		// Complete Bob's 1st task so concurrency lease is freed, then verify 2nd call hits daily quota!
		harnessWs.send(
			JSON.stringify({
				frame: "tunnel.a2a_frame",
				agent_id: agentId,
				trace_id: "trc_bob_1",
				a2a: {
					jsonrpc: "2.0",
					id: bobTask1.data.task.task_id,
					result: {
						kind: "status-update",
						taskId: bobTask1.data.task.task_id,
						status: {
							state: "completed",
							message: { role: "agent", parts: [{ kind: "text", text: "Done for Bob!" }] },
						},
						final: true,
					},
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 150));

		const bobTask2 = await api<{ task?: unknown; agent_error?: string }>(
			`/api/v1/conversations/${bobAgentDm.data.conversation_id}/messages`,
			{
				token: bob.access_token,
				body: { client_msg_id: `bob_agt_${suffix}_2`, content: "Second call over quota" },
			},
		);
		assert.equal(bobTask2.status, 201);
		assert.ok(
			bobTask2.data.agent_error === "个人今日额度已用完",
			`Expected daily quota error, got: ${JSON.stringify(bobTask2.data)}`,
		);

		// Alice inspects usage dashboard & revokes Bob's grant + share link
		const usage = await api<{
			live: { global_used_today: number; per_grant_used_today: Record<string, number> };
			summary: { committed_requests: number };
		}>(`/api/v1/agents/${agentId}/usage`, { token: alice.access_token });
		assert.equal(usage.status, 200);
		assert.equal(usage.data.live.per_grant_used_today[bobGrantId], 1);
		assert.ok(usage.data.summary.committed_requests >= 2);

		const rev = await api<{ status: string }>(`/api/v1/grants/${bobGrantId}/revoke`, {
			method: "POST",
			token: alice.access_token,
		});
		assert.equal(rev.status, 200);
		assert.equal(rev.data.status, "revoked");

		const revLink = await api<{ revoked: boolean }>(`/api/v1/agents/${agentId}/share-links/${link_id}`, {
			method: "DELETE",
			token: alice.access_token,
		});
		assert.equal(revLink.status, 200);

		// Approval-required workflow: Alice switches mode, Bob requests, Alice approves with custom quota
		await api(`/api/v1/agents/${agentId}`, {
			method: "PATCH",
			token: alice.access_token,
			body: { access_mode: "approval_required" },
		});
		const reqGrant = await api<{ grant_id: string; status: string }>(
			`/api/v1/agents/${agentId}/grants/request`,
			{ token: bob.access_token, body: { note: "Please grant 5/day" } },
		);
		assert.equal(reqGrant.status, 201);
		assert.equal(reqGrant.data.status, "pending");

		const incoming = await api<{ grants: Array<{ grant_id: string; status: string }> }>(
			"/api/v1/grants/incoming",
			{ token: alice.access_token },
		);
		assert.ok(
			incoming.data.grants.some((g) => g.grant_id === reqGrant.data.grant_id && g.status === "pending"),
		);

		const decided = await api<{ status: string; quota_limit: { daily_requests: number } }>(
			`/api/v1/grants/${reqGrant.data.grant_id}/decide`,
			{
				token: alice.access_token,
				body: { decision: "approve", daily_requests: 5, allow_group_invite: true },
			},
		);
		assert.equal(decided.status, 200);
		assert.equal(decided.data.status, "active");
		assert.equal(decided.data.quota_limit.daily_requests, 5);

		const mine = await api<{ grants: Array<{ grant_id: string; status: string }> }>(
			"/api/v1/grants/mine",
			{ token: bob.access_token },
		);
		assert.ok(
			mine.data.grants.some((g) => g.grant_id === reqGrant.data.grant_id && g.status === "active"),
		);

		await test("Group mention boundaries, quota settings and grant restrictions", async () => {
			const token = alice.access_token;
			await api(`/api/v1/conversations/${groupId}/messages`, {
				token,
				body: { client_msg_id: crypto.randomUUID(), content: "prejoin-private" },
			});
			const invited = await api(`/api/v1/conversations/${groupId}/agents`, {
				token: bob.access_token,
				body: { agent_id: agentId },
			});
			assert.equal(invited.status, 200);
			const patch = await api(`/api/v1/agents/${agentId}`, {
				token,
				method: "PATCH",
				body: {
					access_mode: "share_link_auto",
					default_quota: { daily_requests: 25, monthly_requests: 200 },
					global_quota: { daily_requests: 300, monthly_requests: 5000, max_concurrent: 1 },
				},
			});
			assert.equal(patch.status, 200);
			const send = (content: string, metadata?: string) =>
				api<{ task?: { task_id: string; status: string } }>(
					`/api/v1/conversations/${groupId}/messages`,
					{
						token: bob.access_token,
						body: { client_msg_id: crypto.randomUUID(), content, metadata_json: metadata },
					},
				);
			const silent = await send(`@${created.data.agent.slug}_suffix hello`);
			assert.equal(silent.data.task, undefined);
			const frame = waitFrame((f) => (f.a2a as { method?: string })?.method === "message/stream");
			const active = await send(`@${created.data.agent.slug} hello`);
			assert.equal(active.data.task?.status, "submitted");
			const payload = JSON.stringify(await frame);
			assert.ok(payload.includes("_suffix hello"));
			assert.ok(!payload.includes("prejoin-private"));
			const queued = await send(`@${created.data.agent.slug} next`);
			assert.equal(queued.data.task?.status, "queued");
			const drained = waitFrame((f) => (f.a2a as { id?: string })?.id === queued.data.task?.task_id);
			await api(`/api/v1/tasks/${active.data.task!.task_id}/cancel`, { token, method: "POST" });
			await drained;
			await api(`/api/v1/tasks/${queued.data.task!.task_id}/cancel`, { token, method: "POST" });
			const history = await api<{
				messages: Array<{ sender_id: string; message_id: string; type: string }>;
			}>(`/api/v1/conversations/${groupId}/messages`, { token });
			const previous = history.data.messages.find(
				(m) => m.type === "markdown" && m.sender_id === agentId,
			);
			assert.ok(previous);
			const reply = await send("继续", JSON.stringify({ reply_to: previous.message_id }));
			assert.ok(reply.data.task);
			await api(`/api/v1/tasks/${reply.data.task.task_id}/cancel`, { token, method: "POST" });
			const edit = await api(`/api/v1/grants/${bobGrantId}/decide`, {
				token,
				body: { decision: "approve", allow_dm: false, monthly_requests: 4 },
			});
			assert.equal(edit.status, 200);
			const denied = await api("/api/v1/conversations/agent-dm", {
				token: bob.access_token,
				body: { agent_id: agentId },
			});
			assert.equal(denied.status, 403);
			const limits = await api<{ live: { global_used_month: number; used_tokens: number } }>(
				`/api/v1/agents/${agentId}/usage`,
				{ token },
			);
			assert.equal(limits.data.live.global_used_month, 6);
			await test("Token ceiling, lifetime grant cap and rolling minute limit", async () => {
				const attempt = async () => {
					const r = await api<{ agent_error: string }>(`/api/v1/conversations/${groupId}/messages`, {
						token: bob.access_token,
						body: {
							client_msg_id: crypto.randomUUID(),
							content: `@${created.data.agent.slug} 再试一次`,
						},
					});
					return r.data.agent_error;
				};
				const change = async (total: number | null, rpm: number | null) => {
					const changed = await api(`/api/v1/grants/${bobGrantId}/decide`, {
						token,
						body: {
							decision: "approve",
							monthly_requests: null,
							total_requests: total,
							requests_per_minute: rpm,
						},
					});
					assert.equal(changed.status, 200);
				};
				await change(4, null);
				assert.match(await attempt(), /累计额度/);
				await change(null, 1);
				assert.match(await attempt(), /频繁/);
				await change(null, null);
				assert.equal(limits.data.live.used_tokens, 600);
				const limited = await api(`/api/v1/agents/${agentId}`, {
					token,
					method: "PATCH",
					body: { global_quota: { total_tokens: 600 } },
				});
				assert.equal(limited.status, 200);
				assert.match(await attempt(), /Token/);
			});
		});
		harnessWs.close();
	});

	await test("Offline Mac queues tasks and cancellation refunds reservation", async () => {
		const token = alice.access_token;
		const agent = await api<{ agent: { agent_id: string } }>("/api/v1/agents", {
			token,
			body: {
				slug: `queue_${suffix}`,
				name: "Offline",
				transport_type: "local_harness",
				global_quota: { monthly_requests: 1 },
			},
		});
		const aid = agent.data.agent.agent_id;
		const dm = await api<{ conversation_id: string }>("/api/v1/conversations/agent-dm", {
			token,
			body: { agent_id: aid },
		});
		const send = () =>
			api<{ task?: { task_id: string; status: string }; agent_error?: string }>(
				`/api/v1/conversations/${dm.data.conversation_id}/messages`,
				{ token, body: { client_msg_id: crypto.randomUUID(), content: "queued" } },
			);
		const first = await send();
		assert.equal(first.data.task?.status, "queued");
		assert.match((await send()).data.agent_error || "", /本月/);
		await api(`/api/v1/tasks/${first.data.task!.task_id}/cancel`, { token, method: "POST" });
		const usage = await api<{ live: { global_used_today: number; global_used_month: number } }>(
			`/api/v1/agents/${aid}/usage`,
			{ token },
		);
		assert.equal(usage.data.live.global_used_month, 0);
		assert.equal(usage.data.live.global_used_today, 0);
	});

	if (["127.0.0.1", "localhost"].includes(new URL(BASE).hostname))
		await test("A2A discovery, signed-in SSE, external task ID and caller resume", async () => {
			const token = alice.access_token;
			const secret = crypto.randomUUID();
			const externalId = "outside_" + crypto.randomUUID();
			const methods: string[] = [];
			const remote = createServer(async (req, res) => {
				if (req.headers.authorization !== "Bearer " + secret) {
					res.writeHead(401).end();
					return;
				}
				if (req.url === "/.well-known/agent-card.json") {
					res.setHeader("Content-Type", "application/json");
					res.end(
						JSON.stringify({
							name: "Search",
							capabilities: { streaming: true },
							skills: [{ id: "search", name: "搜索" }],
						}),
					);
					return;
				}
				let data = "";
				for await (const piece of req) data += piece;
				const { id, method, params } = JSON.parse(data);
				methods.push(method);
				const status = (state: string, text: string) => ({
					state,
					message: { role: "agent", parts: [{ kind: "text", text }] },
				});
				if (method === "message/stream") {
					res.setHeader("Content-Type", "text/event-stream");
					const send = (result: unknown) =>
						res.write("data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\r\n\r\n");
					send({ kind: "status-update", taskId: externalId, status: status("working", "搜索中") });
					send({ kind: "task", id: externalId, status: status("input-required", "请选择范围") });
					res.end();
					return;
				}
				if (params.message?.taskId !== externalId || params.message?.parts[0].text !== "本周") {
					res.writeHead(400).end();
					return;
				}
				res.setHeader("Content-Type", "application/json");
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id,
						result: {
							kind: "task",
							id: externalId,
							status: status("completed", "本周报告"),
							artifacts: [{ artifactId: "doc", parts: [{ kind: "text", text: "摘要" }] }],
						},
					}),
				);
			});
			await new Promise<void>((resolve, reject) => {
				remote.once("error", reject);
				remote.listen(0, "127.0.0.1", resolve);
			});
			try {
				const addr = remote.address();
				assert.ok(addr && typeof addr !== "string");
				const created = await api<{
					agent: { agent_id: string; agent_card: { skills: { name: string }[] } };
				}>("/api/v1/agents", {
					token,
					body: {
						name: "Search",
						slug: "test_" + crypto.randomUUID().slice(0, 12),
						transport_type: "a2a",
						a2a_endpoint_url: `http://127.0.0.1:${addr.port}/agent`,
						a2a_auth: { type: "bearer", token: secret },
					},
				});
				assert.equal(created.status, 201);
				assert.equal(created.data.agent.agent_card.skills[0]?.name, "搜索");
				assert.ok(!JSON.stringify(created.data).includes(secret));
				const dm = await api<{ conversation_id: string }>("/api/v1/conversations/agent-dm", {
					token,
					body: { agent_id: created.data.agent.agent_id },
				});
				const sent = await api<{ task: { task_id: string } }>(
					`/api/v1/conversations/${dm.data.conversation_id}/messages`,
					{ token, body: { client_msg_id: crypto.randomUUID(), content: "调研" } },
				);
				const path = "/api/v1/tasks/" + sent.data.task.task_id;
				async function waitFor(state: string) {
					let last = "";
					for (let i = 0; i < 60; i++) {
						const {
							data: { task },
						} = await api<{
							task: { status: string; result_summary: string; steps: unknown[]; artifacts: unknown[] };
						}>(path, { token });
						if (task.status === state) return task;
						last = task.status;
						if (last === "failed") break;
						await new Promise((r) => setTimeout(r, 100));
					}
					throw new Error("Expected " + state + " but got " + last);
				}
				await waitFor("input-required");
				const resumed = await api(path + "/resume", { token, body: { text: "本周" } });
				assert.equal(resumed.status, 200);
				const final = await waitFor("completed");
				assert.equal(final.result_summary, "本周报告");
				assert.equal(final.artifacts.length, 1);
				assert.ok(final.steps.length >= 3);
				assert.deepEqual(methods, ["message/stream", "message/send"]);
			} finally {
				remote.close();
				remote.closeAllConnections();
			}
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
