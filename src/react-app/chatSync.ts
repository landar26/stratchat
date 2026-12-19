import type { Conversation, Message } from "./models";

export function applyMessage(chats: Conversation[], msg: Message, self: string) {
	const chat = chats.find(c => c.conversation_id === msg.conversation_id);
	if (!chat || msg.seq <= chat.latest_seq) return chats;
	const hidden = chat.hidden_through_seq ?? (chat.is_hidden ? chat.latest_seq : 0);
	const next = {
		...chat, latest_seq: msg.seq, updated_at: msg.created_at, is_hidden: false,
		hidden_through_seq: hidden, last_sender_id: msg.sender_id, last_preview: msg.content.slice(0, 160),
		unread_count: msg.sender_id === self ? 0 :
			Math.max(0, msg.seq - Math.max(chat.last_read_seq, hidden)),
	};
	return [next, ...chats.filter(c => c !== chat)].sort((a, b) => b.updated_at - a.updated_at);
}

export function applyRead(chats: Conversation[], id: string, seq: number) {
	return chats.map(c => {
		if (c.conversation_id !== id || seq <= c.last_read_seq) return c;
		return { ...c, last_read_seq: seq, unread_count: Math.min(c.unread_count, Math.max(0, c.latest_seq - seq)) };
	});
}

export function mergeMessages(current: Message[], incoming: Message[]) {
	const byId = new Map(current.map(m => [m.client_msg_id, m]));
	for (const msg of incoming) {
		if (msg.seq || !byId.has(msg.client_msg_id)) byId.set(msg.client_msg_id, msg);
	}
	return [...byId.values()].sort((a, b) =>
		(a.seq || Infinity) - (b.seq || Infinity) || a.created_at - b.created_at);
}

export function retryDelay(attempt: number) {
	return Math.round(Math.min(30000, 1000 * 2 ** Math.min(5, attempt)) * (0.75 + Math.random() * 0.25));
}

const prefix = "stratchat.history.v1.";
const maxChats = 20;
const maxMessages = 100;

export function clearHistoryCache() {
	try {
		for (let i = sessionStorage.length - 1; i >= 0; i--) {
			const key = sessionStorage.key(i);
			if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
		}
	} catch { /* Private browsing may disable storage. */ }
}

// Store only a continuous tail, never a pending send or an isolated inbox frame.
// The session id prevents an old tab from reusing another login's history.
export class HistoryCache {
	private readonly pages = new Map<string, Message[]>();
	private readonly scope: string;
	constructor(userId: string, sessionId: string) {
		this.scope = prefix + JSON.stringify([userId, sessionId]) + ".";
	}

	read(id: string): Message[] {
		const hit = this.pages.get(id);
		if (hit) return hit;
		try {
			const rows: Message[] = JSON.parse(sessionStorage.getItem(this.scope + id) ?? "[]");
			if (Array.isArray(rows) && rows.length && rows.length <= maxMessages &&
				rows.every((m, i) => m.conversation_id === id && Number.isSafeInteger(m.seq) && m.seq > 0 &&
					(!i || m.seq === rows[i - 1].seq + 1)) &&
				(rows.length >= 50 || rows[0].seq === 1)) {
				this.remember(id, rows);
				return rows;
			}
		} catch { /* Inaccessible or malformed cache is a miss. */ }
		return [];
	}

	private remember(id: string, rows: Message[]) {
		this.pages.delete(id);
		this.pages.set(id, rows);
		if (this.pages.size > maxChats) this.pages.delete(this.pages.keys().next().value!);
	}

	put(id: string, incoming: Message[], latestPage = false) {
		if (!incoming.length || incoming.some(m => m.conversation_id !== id || m.seq <= 0)) return;
		const old = this.read(id);
		const head = old.at(-1)?.seq ?? 0;
		if (!latestPage && incoming[0].seq > head + 1) return;
		// The send acknowledgement and its WebSocket echo often arrive together.
		if (old.length && incoming[0].seq >= old[0].seq && incoming.at(-1)!.seq <= head) return;
		const rows = mergeMessages(old, incoming).filter(m => m.seq > 0).slice(-maxMessages);
		let start = rows.length - 1;
		while (start > 0 && rows[start - 1].seq + 1 === rows[start].seq) start--;
		const tail = rows.slice(start);
		if (!tail.length || (tail[0].seq !== 1 && tail.length < 50)) return;
		this.remember(id, tail);
		try {
			const key = this.scope + id;
			const index = this.scope + "index";
			const ids: string[] = JSON.parse(sessionStorage.getItem(index) ?? "[]");
			const recent = [id, ...ids.filter(other => other !== id)];
			for (const other of recent.slice(maxChats)) sessionStorage.removeItem(this.scope + other);
			sessionStorage.setItem(index, JSON.stringify(recent.slice(0, maxChats)));
			sessionStorage.setItem(key, JSON.stringify(tail));
		} catch { /* Quota exhausted: keep the in-memory page. */ }
	}
}

export function historyQuery(cursor: number, latest?: number, before?: number) {
	if (before) return `before_seq=${before}&limit=50`;
	if (latest === cursor) return null;
	if (!cursor || (latest !== undefined && latest - cursor >= 50)) return "before_seq=latest&limit=50";
	return `since_seq=${cursor}&limit=200`;
}
