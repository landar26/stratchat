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
