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

	onStart(): void {
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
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
		// Serialize registration with last-socket cleanup, including rapid reconnects.
		await this.ctx.blockConcurrencyWhile(async () => {
			await this.env.DB.prepare("INSERT OR IGNORE INTO inbox_presence (user_id) VALUES (?)")
				.bind(userId).run();
		});
		const ack: WsEnvelope<{ user_id: string }> = {
			v: 1,
			event: "inbox.connected",
			ts: Date.now(),
			payload: { user_id: userId },
		};
		connection.send(JSON.stringify(ack));
	}

	private hasLiveSocket(): boolean {
		return this.ctx.getWebSockets().some((ws) => ws.readyState === WebSocket.OPEN);
	}

	private async removeIfOffline(userId: string): Promise<void> {
		await this.ctx.blockConcurrencyWhile(async () => {
			if (this.hasLiveSocket()) return;
			await this.env.DB.prepare("DELETE FROM inbox_presence WHERE user_id = ?")
				.bind(userId).run();
		});
	}

	async onClose(connection: Connection<InboxConnState>): Promise<void> {
		if (connection.state) await this.removeIfOffline(connection.state.userId);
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
		// Inboxes only deliver live events. Clients catch up from conversation history by seq.
		if (!this.hasLiveSocket()) {
			// Repair stale presence after an abrupt reset without polling idle users.
			if (this.ctx.id.name) await this.removeIfOffline(this.ctx.id.name);
			return;
		}
		const frame: WsEnvelope<unknown> = {
			v: 1,
			event,
			ts: Date.now(),
			payload,
		};
		this.broadcast(JSON.stringify(frame));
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
