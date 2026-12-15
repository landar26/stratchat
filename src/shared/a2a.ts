/**
 * Standard A2A (Agent2Agent) protocol types + StratChat A2A-over-WS tunnel frame definitions.
 * Shared across Cloudflare Worker, Web client, and cross-language test vectors.
 */

export type A2ATaskState =
	| "submitted"
	| "queued"
	| "working"
	| "input-required"
	| "completed"
	| "failed"
	| "canceled"
	| "expired";

export type A2APart =
	| { kind: "text"; text: string }
	| {
			kind: "file";
			file: {
				name?: string;
				mimeType?: string;
				uri?: string;
				bytes?: string;
			};
	  }
	| { kind: "data"; data: Record<string, unknown> };

export interface A2AMessage {
	role: "user" | "agent";
	parts: A2APart[];
	messageId?: string;
	metadata?: Record<string, unknown>;
}

export interface A2AArtifact {
	artifactId: string;
	name?: string;
	description?: string;
	parts: A2APart[];
	metadata?: Record<string, unknown>;
}

export interface A2ASkill {
	id: string;
	name: string;
	description?: string;
	tags?: string[];
	examples?: string[];
}

export interface A2AAgentCard {
	name: string;
	description?: string;
	url?: string;
	version?: string;
	capabilities?: {
		streaming?: boolean;
		pushNotifications?: boolean;
		stateTransitionHistory?: boolean;
	};
	defaultInputModes?: string[];
	defaultOutputModes?: string[];
	skills?: A2ASkill[];
	metadata?: Record<string, unknown>;
}

export interface StratChatA2AMetadata {
	input_target?: "caller_input" | "owner_approval";
	approval_action?: string;
	progress_pct?: number;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		duration_ms?: number;
	};
}

export interface A2ATaskStatus {
	state: A2ATaskState;
	message?: A2AMessage;
	timestamp?: string;
}

export interface A2ATask {
	id: string;
	contextId?: string;
	status: A2ATaskStatus;
	artifacts?: A2AArtifact[];
	metadata?: Record<string, unknown>;
}

export interface A2ATaskStatusUpdateEvent {
	kind: "status-update";
	taskId: string;
	contextId?: string;
	status: A2ATaskStatus;
	final?: boolean;
	metadata?: { stratchat?: StratChatA2AMetadata } & Record<string, unknown>;
}

export interface A2ATaskArtifactUpdateEvent {
	kind: "artifact-update";
	taskId: string;
	contextId?: string;
	artifact: A2AArtifact;
	append?: boolean;
	lastChunk?: boolean;
	metadata?: Record<string, unknown>;
}

export interface HarnessCallerContext {
	user_id: string;
	role: "owner" | "guest";
	profile: "owner" | "guest_readonly" | "guest_sandbox";
	require_owner_approval: boolean;
}

export type HarnessTunnelFrame =
	| {
			frame: "tunnel.register";
			ts: number;
			device_id: string;
			agents: Array<{
				agent_id: string;
				profiles: string[];
				agent_card: A2AAgentCard;
			}>;
	  }
	| {
			frame: "tunnel.registered";
			ts: number;
			agent_id: string;
	  }
	| {
			frame: "tunnel.heartbeat";
			ts: number;
	  }
	| {
			frame: "tunnel.a2a_frame";
			agent_id: string;
			trace_id: string;
			caller?: HarnessCallerContext;
			a2a: Record<string, unknown>;
	  }
	| {
			frame: "tunnel.upload_grant.req";
			req_id: string;
			task_id: string;
			filename: string;
			size: number;
			mime: string;
	  }
	| {
			frame: "tunnel.upload_grant.res";
			req_id: string;
			upload_url: string;
			artifact_uri: string;
	  };

export function extractTextFromParts(parts?: A2APart[]): string {
	if (!parts) return "";
	return parts
		.filter((p): p is { kind: "text"; text: string } => p.kind === "text")
		.map((p) => p.text)
		.join("\n")
		.trim();
}
