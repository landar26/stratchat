import { type Connection, type ConnectionContext, Server, type WSMessage } from "partyserver";
import type { WsEnvelope } from "../../shared/protocol";
import type { Env } from "../env";

interface InboxConnState {
	userId: string;
	sessionId: string;
	deviceId: string;
	foreground?: boolean;
}

export class UserInboxDO extends Server<Env> {
	static options = { hibernate: true };

	private schemaReady = false;

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS recent_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				event TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
		`);
		this.schemaReady = true;
	}

	onStart(): void {
		this.ensureSchema();
	}

	async onConnect(connection: Connection<InboxConnState>, ctx: ConnectionContext): Promise<void> {
		const userId = ctx.request.headers.get("x-stratchat-user-id");
		const sessionId = ctx.request.headers.get("x-stratchat-session-id");
		const deviceId = ctx.request.headers.get("x-stratchat-device-id") ?? "";

		if (!userId || !sessionId) {
			connection.close(4401, "Unauthorized");
			return;
		}

		connection.setState({ userId, sessionId, deviceId });
		const ack: WsEnvelope<{ user_id: string }> = {
			v: 1,
			event: "inbox.connected",
			ts: Date.now(),
			payload: { user_id: userId },
		};
		connection.send(JSON.stringify(ack));
	}

	async onMessage(connection: Connection<InboxConnState>, raw: WSMessage): Promise<void> {
		if (raw === "ping") {
			connection.send("pong");
		} else if (connection.state && (raw === "foreground" || raw === "background")) {
			connection.setState({ ...connection.state, foreground: raw === "foreground" });
		}
	}

	async foregroundSessions(): Promise<string[]> {
		const sessions: string[] = [];
		for (const conn of this.getConnections<InboxConnState>()) {
			if (conn.readyState === WebSocket.OPEN && conn.state?.foreground)
				sessions.push(conn.state.sessionId);
		}
		return sessions;
	}

	async pushEvent(event: string, payload: unknown): Promise<void> {
		this.ensureSchema();
		const now = Date.now();
		const frame: WsEnvelope<unknown> = {
			v: 1,
			event,
			ts: now,
			payload,
		};
		const serialized = JSON.stringify(frame);

		this.ctx.storage.sql.exec(
			`INSERT INTO recent_events (event, payload_json, created_at) VALUES (?, ?, ?)`,
			event,
			JSON.stringify(payload),
			now,
		);
		// Keep bounded history in DO SQLite (last 200 inbox notifications)
		this.ctx.storage.sql.exec(
			`DELETE FROM recent_events WHERE id NOT IN (SELECT id FROM recent_events ORDER BY id DESC LIMIT 200)`,
		);

		this.broadcast(serialized);
	}

	async disconnectSession(sessionId: string): Promise<void> {
		for (const conn of this.getConnections<InboxConnState>()) {
			if (conn.state?.sessionId === sessionId) {
				conn.send(JSON.stringify({ v: 1, event: "session.revoked", ts: Date.now(), payload: {} }));
				conn.close(4401, "Session revoked");
			}
		}
	}
}
