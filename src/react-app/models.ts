import { t } from "./i18n";

export interface User {
	user_id: string;
	email?: string | null;
	display_name: string | null;
	avatar_url: string | null;
}

export interface Conversation {
	is_hidden?: boolean;
	hidden_through_seq?: number | null;
	updated_at: number;
	latest_seq: number;
	last_read_seq: number;
	last_sender_id?: string;
	last_preview: string | null;
	unread_count: number;
	conversation_id: string;
	type: string;
	title: string | null;
	members: Array<{
		principal_id: string;
		principal_type: string;
		role?: string;
		display_name: string | null;
		avatar_url: string | null;
	}>;
}

export interface Message {
	conversation_id: string;
	created_at: number;
	seq: number;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	sender_type: string;
	type: string;
	content: string;
	metadata_json?: string;
}

export interface FriendItem {
	friendship_id: string;
	status: string;
	note?: string | null;
	user: User;
}

export function metaOf(message: Message): Record<string, unknown> {
	try {
		return JSON.parse(message.metadata_json || "{}") ?? {};
	} catch {
		return {};
	}
}
export const chatTitle = (c: Conversation, id: string) => {
	const peer = c.members.find((m) => m.principal_id !== id);
	return c.title || peer?.display_name || t("chat.defaultTitle");
};
