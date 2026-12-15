import { type Connection, type ConnectionContext, Server, type WSMessage } from "partyserver";
import type {
	ConversationMessage,
	MessageType,
	PrincipalType,
	WsEnvelope,
	WsReadCursorPayload,
	WsSendMessagePayload,
	WsSyncPullPayload,
} from "../../shared/protocol";
import type { Env } from "../env";
import { sendApnsPushToUser } from "../lib/apns";
import { prefixedId } from "../lib/crypto";
import { MAX_MESSAGE_LENGTH, MAX_SYNC_BATCH } from "../limits";

interface ConnState {
	userId: string;
	sessionId: string;
	deviceId: string;
	conversationId: string;
}

interface MessageRow {
	[key: string]: SqlStorageValue;
	seq: number;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	sender_type: string;
	type: string;
	content: string;
	metadata_json: string | null;
	created_at: number;
}

export interface AppendMessageInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	senderType: PrincipalType;
	type?: MessageType;
	content: string;
	metadataJson?: string;
	memberUserIds?: string[];
}

export class ConversationDO extends Server<Env> {
	static options = { hibernate: true };

	private schemaReady = false;

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS messages (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				message_id TEXT UNIQUE NOT NULL,
				client_msg_id TEXT UNIQUE NOT NULL,
				sender_id TEXT NOT NULL,
				sender_type TEXT NOT NULL,
				type TEXT NOT NULL,
				content TEXT NOT NULL,
				metadata_json TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS read_cursors (
				principal_id TEXT PRIMARY KEY,
				last_read_seq INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
		`);
		this.schemaReady = true;
	}

	onStart(): void {
		this.ensureSchema();
	}

	private getConversationId(fallback?: string): string {
		if (fallback) {
			this.ctx.storage.sql.exec(
				`INSERT INTO meta (key, value) VALUES ('conversation_id', ?)
				 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
				fallback,
			);
			return fallback;
		}
		const row = this.ctx.storage.sql
			.exec(`SELECT value FROM meta WHERE key = 'conversation_id'`)
			.toArray()[0] as { value: string } | undefined;
		return row?.value ?? this.name;
	}

	private getLatestSeq(): number {
		const row = this.ctx.storage.sql
			.exec(`SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM messages`)
			.toArray()[0] as { latest_seq: number } | undefined;
		return Number(row?.latest_seq ?? 0);
	}

	private toMessage(row: MessageRow, conversationId: string): ConversationMessage {
		return {
			seq: Number(row.seq),
			message_id: String(row.message_id),
			client_msg_id: String(row.client_msg_id),
			conversation_id: conversationId,
			sender_id: String(row.sender_id),
			sender_type: row.sender_type as PrincipalType,
			type: row.type as MessageType,
			content: String(row.content),
			metadata_json: row.metadata_json ?? undefined,
			created_at: Number(row.created_at),
		};
	}

	private envelope<T>(event: string, payload: T): string {
		const msg: WsEnvelope<T> = {
			v: 1,
			event,
			ts: Date.now(),
			payload,
		};
		return JSON.stringify(msg);
	}

	async onConnect(connection: Connection<ConnState>, ctx: ConnectionContext): Promise<void> {
		const userId = ctx.request.headers.get("x-stratchat-user-id");
		const sessionId = ctx.request.headers.get("x-stratchat-session-id");
		const deviceId = ctx.request.headers.get("x-stratchat-device-id") ?? "";
		const conversationId = ctx.request.headers.get("x-stratchat-conversation-id") ?? this.name;

		if (!userId || !sessionId) {
			connection.close(4401, "Unauthorized");
			return;
		}

		this.getConversationId(conversationId);
		connection.setState({ userId, sessionId, deviceId, conversationId });

		const sinceParam = new URL(ctx.request.url).searchParams.get("since_seq");
		const latestSeq = this.getLatestSeq();
		connection.send(
			this.envelope("conversation.connected", {
				conversation_id: conversationId,
				latest_seq: latestSeq,
			}),
		);

		if (sinceParam !== null) {
			const sinceSeq = Math.max(0, Number.parseInt(sinceParam, 10) || 0);
			const messages = this.queryMessages(conversationId, sinceSeq, 100);
			connection.send(
				this.envelope("sync.batch", {
					conversation_id: conversationId,
					since_seq: sinceSeq,
					latest_seq: latestSeq,
					messages,
				}),
			);
		}
	}

	async disconnectSession(sessionId: string) {
		for (const conn of this.getConnections<ConnState>()) {
			if (conn.state?.sessionId === sessionId) {
				conn.send(this.envelope("session.revoked", {}));
				conn.close(4401, "Session revoked");
			}
		}
	}

	// Exclude links, attachment metadata and approval cards. Never include pre-join messages.
	async groupContext(joinedAt: number, beforeSeq: number) {
		this.ensureSchema();
		return this.ctx.storage.sql
			.exec<{ sender_type: string; content: string }>(
				`SELECT sender_type, substr(content,1,600) AS content FROM messages
             WHERE created_at > ? AND seq < ? AND type IN ('text','markdown')
             AND sender_type IN ('user','agent') ORDER BY seq DESC LIMIT 20`,
				joinedAt,
				beforeSeq,
			)
			.toArray()
			.reverse();
	}

	async replyAgent(messageId: string): Promise<string | null> {
		this.ensureSchema();
		return (
			this.ctx.storage.sql
				.exec<{ sender_id: string }>(
					"SELECT sender_id FROM messages WHERE message_id=? AND sender_type='agent'",
					messageId,
				)
				.toArray()[0]?.sender_id ?? null
		);
	}

	private queryMessages(conversationId: string, sinceSeq: number, limit: number): ConversationMessage[] {
		const safeLimit = Math.min(Math.max(1, limit), MAX_SYNC_BATCH);
		const rows = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages
				 WHERE seq > ?
				 ORDER BY seq ASC
				 LIMIT ?`,
				sinceSeq,
				safeLimit,
			)
			.toArray();
		return rows.map((r) => this.toMessage(r, conversationId));
	}

	async listMessages(
		conversationId: string,
		sinceSeq = 0,
		limit = 50,
	): Promise<{ latest_seq: number; messages: ConversationMessage[] }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		return {
			latest_seq: this.getLatestSeq(),
			messages: this.queryMessages(cid, sinceSeq, limit),
		};
	}

	async appendMessage(
		input: AppendMessageInput,
	): Promise<ConversationMessage & { duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const content = input.content.trim();
		if (!content || content.length > MAX_MESSAGE_LENGTH) {
			throw new Error("Invalid message length.");
		}

		if (input.senderType === "user") {
			const denied = await this.env.DB.prepare(
				`SELECT 1 FROM conversations c LEFT JOIN friendships f ON c.dm_key='dm_human:' || f.pair_key
				 WHERE c.conversation_id=? AND c.type='dm_human' AND COALESCE(f.status, '')<>'accepted'`,
			)
				.bind(conversationId)
				.first();
			if (denied) throw new Error("双方已不是好友，无法发送私聊消息");
		}
		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];

		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return { ...this.toMessage(existing, conversationId), duplicate: true };
		}

		const now = Date.now();
		const messageId = prefixedId("msg");
		const msgType: MessageType = input.type ?? "text";

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				input.senderType,
				msgType,
				content,
				input.metadataJson ?? null,
				now,
			)
			.toArray()[0];

		const message = this.toMessage(inserted, conversationId);
		await this.env.DB.prepare(
			`UPDATE conversations SET latest_seq=?, last_preview=?, last_sender_id=?, updated_at=?
			 WHERE conversation_id=? AND latest_seq < ?`,
		)
			.bind(
				message.seq,
				message.content.slice(0, 160),
				message.sender_id,
				now,
				conversationId,
				message.seq,
			)
			.run();
		this.broadcast(this.envelope("message.created", message));

		// Fan out inbox updates to human members in the background
		const memberUserIds = input.memberUserIds ?? (await this.loadMemberUserIds(conversationId));
		this.ctx.waitUntil(this.notifyMembersInbox(memberUserIds, message));

		return message;
	}

	async upsertTaskCard(input: {
		conversationId: string;
		clientMsgId: string;
		senderId: string;
		content: string;
		metadataJson: string;
	}): Promise<ConversationMessage> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];

		if (existing) {
			const updated = this.ctx.storage.sql
				.exec<MessageRow>(
					`UPDATE messages SET content = ?, metadata_json = ?
					 WHERE client_msg_id = ?
					 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
					input.content,
					input.metadataJson,
					input.clientMsgId,
				)
				.toArray()[0];
			const msg = this.toMessage(updated, conversationId);
			await this.env.DB.prepare(
				"UPDATE conversations SET last_preview=? WHERE conversation_id=? AND latest_seq=?",
			)
				.bind(msg.content.slice(0, 160), conversationId, msg.seq)
				.run();
			this.broadcast(this.envelope("message.updated", msg));
			this.ctx.waitUntil(
				this.notifyMembersInbox(await this.loadMemberUserIds(conversationId), msg, "message.updated"),
			);
			return msg;
		}

		return this.appendMessage({
			conversationId,
			clientMsgId: input.clientMsgId,
			senderId: input.senderId,
			senderType: "agent",
			type: "task_card",
			content: input.content,
			metadataJson: input.metadataJson,
		});
	}

	async markRead(
		conversationId: string,
		userId: string,
		lastReadSeq: number,
	): Promise<{ last_read_seq: number }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		const latest = this.getLatestSeq();
		const old =
			this.ctx.storage.sql
				.exec<{ last_read_seq: number }>(
					"SELECT last_read_seq FROM read_cursors WHERE principal_id=?",
					userId,
				)
				.toArray()[0]?.last_read_seq ?? 0;
		const clamped = Math.max(old, Math.min(Math.trunc(lastReadSeq), latest));
		if (!Number.isFinite(clamped) || clamped === old) return { last_read_seq: old };
		const now = Date.now();

		this.ctx.storage.sql.exec(
			`INSERT INTO read_cursors (principal_id, last_read_seq, updated_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT (principal_id) DO UPDATE SET
			   last_read_seq = MAX(read_cursors.last_read_seq, excluded.last_read_seq),
			   updated_at = excluded.updated_at`,
			userId,
			clamped,
			now,
		);

		this.broadcast(
			this.envelope("conversation.read", {
				conversation_id: cid,
				user_id: userId,
				last_read_seq: clamped,
			}),
		);

		await this.env.DB.prepare(
			`UPDATE conversation_members SET last_read_seq = MAX(last_read_seq, ?)
			 WHERE conversation_id = ? AND principal_id = ?`,
		)
			.bind(clamped, cid, userId)
			.run();
		const inbox = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(userId));
		this.ctx.waitUntil(
			inbox.pushEvent("conversation.read", {
				conversation_id: cid,
				user_id: userId,
				last_read_seq: clamped,
			}),
		);

		return { last_read_seq: clamped };
	}

	private async loadMemberUserIds(conversationId: string): Promise<string[]> {
		const { results } = await this.env.DB.prepare(
			`SELECT principal_id FROM conversation_members
			 WHERE conversation_id = ? AND principal_type = 'user'`,
		)
			.bind(conversationId)
			.all<{ principal_id: string }>();
		return results.map((r) => r.principal_id);
	}

	private async notifyMembersInbox(
		memberUserIds: string[],
		message: ConversationMessage,
		event = "message.created",
	): Promise<void> {
		if (event === "message.created" && message.sender_type === "user" && this.env.APNS_KEY_ID) {
			const rows = await this.env.DB.prepare(
				`SELECT u.user_id, u.handle, c.type, c.title FROM conversation_members m
				 JOIN users u ON m.principal_id=u.user_id JOIN conversations c ON c.conversation_id=m.conversation_id
				 WHERE m.conversation_id=? AND m.principal_id<>?`,
			)
				.bind(message.conversation_id, message.sender_id)
				.all<{ user_id: string; handle: string; type: string; title: string }>();
			const mentions = message.content.toLowerCase().match(/@[a-z0-9_.-]+/g) ?? [];
			for (const peer of rows.results) {
				if (
					peer.type === "dm_human" ||
					(peer.type === "group" && mentions.some((m) => m === "@" + peer.handle))
				) {
					this.ctx.waitUntil(
						sendApnsPushToUser(this.env, peer.user_id, {
							title: peer.title || "收到新消息",
							body: message.content.slice(0, 140),
							threadId: message.conversation_id,
							data: { conversation_id: message.conversation_id, message_id: message.message_id },
						}),
					);
				}
			}
		}
		await Promise.allSettled(
			memberUserIds.map(async (uid) => {
				const inboxId = this.env.USER_INBOX.idFromName(uid);
				const stub = this.env.USER_INBOX.get(inboxId);
				await stub.pushEvent(event, message);
			}),
		);
	}

	async onMessage(connection: Connection<ConnState>, raw: WSMessage): Promise<void> {
		if (typeof raw !== "string") return;
		if (raw === "ping") {
			connection.send("pong");
			return;
		}
		const state = connection.state;
		if (!state) {
			connection.close(4401, "Unauthorized");
			return;
		}

		let parsed: WsEnvelope<unknown>;
		try {
			parsed = JSON.parse(raw) as WsEnvelope<unknown>;
		} catch {
			connection.send(this.envelope("error", { code: "invalid_json", message: "Invalid JSON frame." }));
			return;
		}

		try {
			if (parsed.event === "sync.pull") {
				const p = parsed.payload as WsSyncPullPayload;
				const sinceSeq = Math.max(0, Number(p?.since_seq ?? 0));
				const limit = Number(p?.limit ?? 50);
				const messages = this.queryMessages(state.conversationId, sinceSeq, limit);
				connection.send(
					this.envelope("sync.batch", {
						conversation_id: state.conversationId,
						since_seq: sinceSeq,
						latest_seq: this.getLatestSeq(),
						messages,
					}),
				);
				return;
			}

			if (parsed.event === "message.send") {
				const p = parsed.payload as WsSendMessagePayload;
				if (
					!p?.client_msg_id ||
					typeof p.content !== "string" ||
					!["text", "markdown"].includes(p.type ?? "text")
				) {
					connection.send(
						this.envelope("error", {
							code: "invalid_payload",
							message: "client_msg_id and content are required.",
						}),
					);
					return;
				}
				const msg = await this.appendMessage({
					conversationId: state.conversationId,
					clientMsgId: p.client_msg_id,
					senderId: state.userId,
					senderType: "user",
					type: p.type ?? "text",
					content: p.content,
					metadataJson: p.metadata_json,
				});
				connection.send(
					this.envelope("message.ack", {
						client_msg_id: msg.client_msg_id,
						message_id: msg.message_id,
						seq: msg.seq,
					}),
				);
				return;
			}

			if (parsed.event === "conversation.read") {
				const p = parsed.payload as WsReadCursorPayload;
				await this.markRead(state.conversationId, state.userId, Number(p?.last_read_seq ?? 0));
				return;
			}
		} catch (err) {
			connection.send(
				this.envelope("error", {
					code: "dispatch_failed",
					message: err instanceof Error ? err.message : "Failed to handle message.",
				}),
			);
		}
	}
}
