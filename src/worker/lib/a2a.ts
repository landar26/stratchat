import type {
	A2AAgentCard,
	A2AMessage,
	A2ATask,
	A2ATaskArtifactUpdateEvent,
	A2ATaskStatusUpdateEvent,
} from "../../shared/a2a";
import { validateA2AEndpointUrl } from "./ssrf";

export interface A2ARemoteAuth {
	type: "none" | "bearer" | "api_key";
	token?: string;
	headerName?: string;
}

function buildAuthHeaders(auth?: A2ARemoteAuth): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	if (!auth || auth.type === "none" || !auth.token) return headers;
	if (auth.type === "bearer") {
		headers.Authorization = `Bearer ${auth.token}`;
	} else if (auth.type === "api_key") {
		headers[auth.headerName || "X-API-Key"] = auth.token;
	}
	return headers;
}

/**
 * Fetches /.well-known/agent-card.json (falling back to /.well-known/agent.json)
 * per A2A discovery spec.
 */
export async function discoverA2AAgentCard(
	endpointUrl: string,
	auth?: A2ARemoteAuth,
	options: { allowLocal?: boolean } = {},
): Promise<A2AAgentCard> {
	const base = validateA2AEndpointUrl(endpointUrl, options);
	const origin = base.origin;
	const candidates = [
		`${origin}/.well-known/agent-card.json`,
		`${origin}/.well-known/agent.json`,
	];

	let lastErr = "Agent card not found";
	for (const url of candidates) {
		try {
			const res = await fetch(url, {
				method: "GET",
				headers: buildAuthHeaders(auth),
			});
			if (res.ok) {
				const card = (await res.json()) as A2AAgentCard;
				if (card && typeof card.name === "string") {
					return card;
				}
			} else {
				lastErr = `HTTP ${res.status} from ${url}`;
			}
		} catch (err) {
			lastErr = err instanceof Error ? err.message : String(err);
		}
	}
	throw new Error(`Failed to discover A2A AgentCard: ${lastErr}`);
}

export interface A2ADispatchCallbacks {
	onStatusUpdate?: (evt: A2ATaskStatusUpdateEvent) => Promise<void> | void;
	onArtifactUpdate?: (evt: A2ATaskArtifactUpdateEvent) => Promise<void> | void;
}

/**
 * Sends a standard A2A JSON-RPC 2.0 `message/stream` or `message/send` request.
 */
export async function invokeRemoteA2A(
	endpointUrl: string,
	params: {
		taskId: string;
		contextId: string;
		message: A2AMessage;
		stream?: boolean;
		pushNotificationUrl?: string;
		pushNotificationToken?: string;
		auth?: A2ARemoteAuth;
		allowLocal?: boolean;
	},
	callbacks: A2ADispatchCallbacks = {},
): Promise<A2ATask | null> {
	const target = validateA2AEndpointUrl(endpointUrl, {
		allowLocal: params.allowLocal,
	});
	const method = params.stream ? "message/stream" : "message/send";

	const rpcBody = {
		jsonrpc: "2.0",
		id: params.taskId,
		method,
		params: {
			id: params.taskId,
			contextId: params.contextId,
			message: params.message,
			...(params.pushNotificationUrl
				? {
						configuration: {
							pushNotificationConfig: {
								url: params.pushNotificationUrl,
								token: params.pushNotificationToken,
							},
						},
					}
				: {}),
		},
	};

	const res = await fetch(target.toString(), {
		method: "POST",
		headers: buildAuthHeaders(params.auth),
		body: JSON.stringify(rpcBody),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`Remote A2A error (${res.status}): ${text.slice(0, 300)}`);
	}

	const ct = (res.headers.get("content-type") ?? "").toLowerCase();
	if (ct.includes("text/event-stream") && res.body) {
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		let finalTask: A2ATask | null = null;

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			let sep = buffer.indexOf("\n\n");
			while (sep !== -1) {
				const rawChunk = buffer.slice(0, sep);
				buffer = buffer.slice(sep + 2);
				for (const line of rawChunk.split("\n")) {
					if (!line.startsWith("data:")) continue;
					const dataStr = line.slice(5).trim();
					if (!dataStr || dataStr === "[DONE]") continue;
					try {
						const envelope = JSON.parse(dataStr) as { result?: unknown };
						const result = envelope.result as Record<string, unknown> | undefined;
						if (!result) continue;
						if (result.kind === "status-update") {
							await callbacks.onStatusUpdate?.(
								result as unknown as A2ATaskStatusUpdateEvent,
							);
						} else if (result.kind === "artifact-update") {
							await callbacks.onArtifactUpdate?.(
								result as unknown as A2ATaskArtifactUpdateEvent,
							);
						} else if (result.id && result.status) {
							finalTask = result as unknown as A2ATask;
						}
					} catch {
						// Ignore malformed SSE event chunks
					}
				}
				sep = buffer.indexOf("\n\n");
			}
		}
		return finalTask;
	}

	const json = (await res.json()) as {
		result?: A2ATask;
		error?: { code: number; message: string };
	};
	if (json.error) {
		throw new Error(`A2A JSON-RPC error ${json.error.code}: ${json.error.message}`);
	}
	return json.result ?? null;
}

export async function cancelRemoteA2ATask(
	endpointUrl: string,
	taskId: string,
	auth?: A2ARemoteAuth,
	options: { allowLocal?: boolean } = {},
): Promise<void> {
	const target = validateA2AEndpointUrl(endpointUrl, options);
	await fetch(target.toString(), {
		method: "POST",
		headers: buildAuthHeaders(auth),
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: `cancel_${taskId}`,
			method: "tasks/cancel",
			params: { id: taskId },
		}),
	});
}
