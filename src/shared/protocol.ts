export type PrincipalType = "user" | "agent";
export type ConversationType = "dm_human" | "dm_agent" | "group";
export type MessageType =
	| "text"
	| "markdown"
	| "media"
	| "agent_card"
	| "task_card"
	| "system";

export interface UserSummary {
	user_id: string;
	email?: string;
	handle: string | null;
	display_name: string | null;
	avatar_url: string | null;
}

export interface SessionSummary {
	session_id: string;
	device_id: string;
	platform: string;
	device_name: string | null;
	is_current: boolean;
	last_seen: number;
	created_at: number;
}

export interface ConversationMessage {
	seq: number;
	message_id: string;
	client_msg_id: string;
	conversation_id: string;
	sender_id: string;
	sender_type: PrincipalType;
	type: MessageType;
	content: string;
	metadata_json?: string;
	created_at: number;
}

export interface WsEnvelope<T = unknown> {
	v: 1;
	event: string;
	ts: number;
	trace_id?: string;
	payload: T;
}

export interface WsSendMessagePayload {
	client_msg_id: string;
	type?: MessageType;
	content: string;
	metadata_json?: string;
}

export interface WsSyncPullPayload {
	since_seq: number;
	limit?: number;
}

export interface WsReadCursorPayload {
	last_read_seq: number;
}

export const HANDLE_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
