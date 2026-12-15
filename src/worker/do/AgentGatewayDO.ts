import {
	type Connection,
	type ConnectionContext,
	Server,
	type WSMessage,
} from "partyserver";
import {
	type A2AArtifact,
	type A2ATaskArtifactUpdateEvent,
	type A2ATaskState,
	type A2ATaskStatusUpdateEvent,
	type HarnessCallerContext,
	type HarnessTunnelFrame,
	extractTextFromParts,
} from "../../shared/a2a";
import type { Env } from "../env";
import {
	type A2ARemoteAuth,
	cancelRemoteA2ATask,
	invokeRemoteA2A,
} from "../lib/a2a";
import { sendApnsPushToUser } from "../lib/apns";
import { prefixedId } from "../lib/crypto";

interface HarnessConnState {
	agentId: string;
	ownerUserId: string;
	deviceId: string;
	connectedAt: number;
}

interface TaskRow {
	[key: string]: SqlStorageValue;
	task_id: string;
	agent_id: string;
	conversation_id: string;
	trigger_message_id: string;
	task_card_client_msg_id: string;
	caller_user_id: string;
	owner_user_id: string;
	grant_id: string | null;
	transport_type: string;
	a2a_endpoint_url: string | null;
	a2a_auth_json: string | null;
	status: string;
	progress_text: string;
	result_summary: string;
	artifacts_json: string;
	error_message: string | null;
	input_target: string | null;
	input_prompt: string | null;
	created_at: number;
	started_at: number | null;
	finished_at: number | null;
}

export interface DispatchTaskRequest {
	agentId: string;
	agentName: string;
	ownerUserId: string;
	conversationId: string;
	triggerMessageId: string;
	callerUserId: string;
	grantId?: string | null;
	transportType: "a2a" | "local_harness";
	a2aEndpointUrl?: string | null;
	a2aAuth?: A2ARemoteAuth;
	caller: HarnessCallerContext;
	promptText: string;
	globalDailyLimit?: number;
	maxConcurrent?: number;
	grantDailyLimit?: number;
	grantMaxConcurrent?: number;
	allowLocalA2A?: boolean;
	webhookBaseUrl?: string;
}

const TERMINAL_STATES = new Set<string>([
	"completed",
	"failed",
	"canceled",
	"expired",
]);

function dayBucketKey(prefix: string): string {
	const d = new Date().toISOString().slice(0, 10);
	return `${prefix}:day:${d}`;
}

export class AgentGatewayDO extends Server<Env> {
	static options = { hibernate: true };
	private schemaReady = false;

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);

		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS tasks (
				task_id TEXT PRIMARY KEY,
				agent_id TEXT NOT NULL,
				conversation_id TEXT NOT NULL,
				trigger_message_id TEXT NOT NULL,
				task_card_client_msg_id TEXT NOT NULL,
				caller_user_id TEXT NOT NULL,
				owner_user_id TEXT NOT NULL,
				grant_id TEXT,
				transport_type TEXT NOT NULL,
				a2a_endpoint_url TEXT,
				a2a_auth_json TEXT,
				status TEXT NOT NULL,
				progress_text TEXT NOT NULL DEFAULT '',
				result_summary TEXT NOT NULL DEFAULT '',
				artifacts_json TEXT NOT NULL DEFAULT '[]',
				error_message TEXT,
				input_target TEXT,
				input_prompt TEXT,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				finished_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS active_leases (
				task_id TEXT PRIMARY KEY,
				caller_user_id TEXT NOT NULL,
				started_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS quota_usage (
				bucket_key TEXT PRIMARY KEY,
				used_units INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL
			);
		`);
		this.schemaReady = true;
	}

	onStart(): void {
		this.ensureSchema();
	}

	private getHarnessConnections(): Connection<HarnessConnState>[] {
		return Array.from(this.getConnections<HarnessConnState>());
	}

	async getPresence(): Promise<{
		online: boolean;
		harness_connections: number;
		active_tasks: number;
	}> {
		this.ensureSchema();
		const conns = this.getHarnessConnections();
		const leaseRow = this.ctx.storage.sql
			.exec(`SELECT COUNT(*) AS cnt FROM active_leases`)
			.toArray()[0] as { cnt: number } | undefined;
		return {
			online: conns.length > 0,
			harness_connections: conns.length,
			active_tasks: Number(leaseRow?.cnt ?? 0),
		};
	}

	async getQuotaSummary(): Promise<{
		global_used_today: number;
		active_tasks: number;
		per_grant_used_today: Record<string, number>;
	}> {
		this.ensureSchema();
		const daySuffix = `:day:${new Date().toISOString().slice(0, 10)}`;
		const globalUsed = this.getQuotaUsed(dayBucketKey("global"));
		const leaseRow = this.ctx.storage.sql
			.exec(`SELECT COUNT(*) AS cnt FROM active_leases`)
			.toArray()[0] as { cnt: number } | undefined;

		const grantRows = this.ctx.storage.sql
			.exec(
				`SELECT bucket_key, used_units FROM quota_usage WHERE bucket_key LIKE ?`,
				`grant:%${daySuffix}`,
			)
			.toArray() as Array<{ bucket_key: string; used_units: number }>;

		const perGrant: Record<string, number> = {};
		for (const r of grantRows) {
			const grantId = r.bucket_key
				.replace(/^grant:/, "")
				.replace(daySuffix, "");
			perGrant[grantId] = Number(r.used_units);
		}

		return {
			global_used_today: globalUsed,
			active_tasks: Number(leaseRow?.cnt ?? 0),
			per_grant_used_today: perGrant,
		};
	}

	async onConnect(
		connection: Connection<HarnessConnState>,
		ctx: ConnectionContext,
	): Promise<void> {
		this.ensureSchema();
		const agentId = ctx.request.headers.get("x-stratchat-agent-id");
		const ownerUserId = ctx.request.headers.get("x-stratchat-owner-user-id");
		const deviceId = ctx.request.headers.get("x-stratchat-device-id") ?? "";

		if (!agentId || !ownerUserId) {
			connection.close(4401, "Unauthorized harness");
			return;
		}

		connection.setState({
			agentId,
			ownerUserId,
			deviceId,
			connectedAt: Date.now(),
		});

		const ack: HarnessTunnelFrame = {
			frame: "tunnel.registered",
			ts: Date.now(),
			agent_id: agentId,
		};
		connection.send(JSON.stringify(ack));

		this.ctx.waitUntil(
			this.notifyInbox(ownerUserId, "agent.presence.changed", {
				agent_id: agentId,
				online: true,
				device_id: deviceId,
			}),
		);
	}

	async onClose(connection: Connection<HarnessConnState>): Promise<void> {
		const state = connection.state;
		if (!state) return;
		const remaining = this.getHarnessConnections().filter(
			(c) => c.id !== connection.id,
		);
		if (remaining.length === 0) {
			this.ctx.waitUntil(
				this.notifyInbox(state.ownerUserId, "agent.presence.changed", {
					agent_id: state.agentId,
					online: false,
					device_id: state.deviceId,
				}),
			);
		}
	}

	async onMessage(
		connection: Connection<HarnessConnState>,
		raw: WSMessage,
	): Promise<void> {
		this.ensureSchema();
		if (typeof raw !== "string" || raw === "ping") {
			if (raw === "ping") connection.send("pong");
			return;
		}
		const state = connection.state;
		if (!state) return;

		let frame: HarnessTunnelFrame;
		try {
			frame = JSON.parse(raw) as HarnessTunnelFrame;
		} catch {
			return;
		}

		if (frame.frame === "tunnel.heartbeat") {
			return;
		}

		if (frame.frame === "tunnel.register") {
			const match = frame.agents.find((a) => a.agent_id === state.agentId);
			if (match) {
				this.ctx.waitUntil(
					this.env.DB.prepare(
						`UPDATE agents SET agent_card_json = ?, host_device_id = ?, updated_at = ?
						 WHERE agent_id = ?`,
					)
						.bind(
							JSON.stringify(match.agent_card),
							frame.device_id || state.deviceId,
							Date.now(),
							state.agentId,
						)
						.run()
						.catch(() => undefined),
				);
			}
			connection.send(
				JSON.stringify({
					frame: "tunnel.registered",
					ts: Date.now(),
					agent_id: state.agentId,
				} satisfies HarnessTunnelFrame),
			);
			return;
		}

		if (frame.frame === "tunnel.upload_grant.req") {
			const safeName = frame.filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
			const key = `artifacts/${frame.task_id}/${prefixedId("art", 8)}_${safeName}`;
			connection.send(
				JSON.stringify({
					frame: "tunnel.upload_grant.res",
					req_id: frame.req_id,
					upload_url: `/api/v1/tasks/${frame.task_id}/artifacts?key=${encodeURIComponent(key)}`,
					artifact_uri: `r2://${key}`,
				} satisfies HarnessTunnelFrame),
			);
			return;
		}

		if (frame.frame === "tunnel.a2a_frame") {
			const result = frame.a2a?.result as Record<string, unknown> | undefined;
			if (!result) return;
			if (result.kind === "status-update") {
				await this.handleA2AStatusUpdate(
					result as unknown as A2ATaskStatusUpdateEvent,
				);
			} else if (result.kind === "artifact-update") {
				await this.handleA2AArtifactUpdate(
					result as unknown as A2ATaskArtifactUpdateEvent,
				);
			}
		}
	}

	private getQuotaUsed(bucketKey: string): number {
		const row = this.ctx.storage.sql
			.exec(`SELECT used_units FROM quota_usage WHERE bucket_key = ?`, bucketKey)
			.toArray()[0] as { used_units: number } | undefined;
		return Number(row?.used_units ?? 0);
	}

	private adjustQuota(bucketKey: string, delta: number): void {
		const now = Date.now();
		this.ctx.storage.sql.exec(
			`INSERT INTO quota_usage (bucket_key, used_units, updated_at)
			 VALUES (?, MAX(0, ?), ?)
			 ON CONFLICT (bucket_key) DO UPDATE SET
			   used_units = MAX(0, quota_usage.used_units + ?),
			   updated_at = excluded.updated_at`,
			bucketKey,
			delta,
			now,
			delta,
		);
	}

	async dispatchTask(req: DispatchTaskRequest): Promise<{
		task_id: string;
		status: A2ATaskState;
		task_card_message_id?: string;
	}> {
		this.ensureSchema();
		const now = Date.now();

		// 1. Atomic concurrency checks (global + per-caller/grant)
		const maxConcurrent = req.maxConcurrent ?? 3;
		const leaseRow = this.ctx.storage.sql
			.exec(`SELECT COUNT(*) AS cnt FROM active_leases`)
			.toArray()[0] as { cnt: number } | undefined;
		if (Number(leaseRow?.cnt ?? 0) >= maxConcurrent) {
			throw new Error("Agent concurrency limit reached. Please retry shortly.");
		}
		if (req.grantId) {
			const callerLeaseRow = this.ctx.storage.sql
				.exec(
					`SELECT COUNT(*) AS cnt FROM active_leases WHERE caller_user_id = ?`,
					req.callerUserId,
				)
				.toArray()[0] as { cnt: number } | undefined;
			const grantMaxConc = req.grantMaxConcurrent ?? 1;
			if (Number(callerLeaseRow?.cnt ?? 0) >= grantMaxConc) {
				throw new Error("Personal concurrency limit reached for this agent.");
			}
		}

		// 2. Atomic daily quota checks (global + per-grant) & Reserve
		const globalBucket = dayBucketKey("global");
		const globalLimit = req.globalDailyLimit ?? 200;
		if (this.getQuotaUsed(globalBucket) >= globalLimit) {
			throw new Error("Agent daily quota exceeded.");
		}

		const grantBucket = req.grantId ? dayBucketKey(`grant:${req.grantId}`) : null;
		if (grantBucket) {
			const grantLimit = req.grantDailyLimit ?? 20;
			if (this.getQuotaUsed(grantBucket) >= grantLimit) {
				throw new Error("Your daily quota for this agent has been exceeded.");
			}
		}

		// Check harness online before reserving
		let harnessConn: Connection<HarnessConnState> | undefined;
		if (req.transportType === "local_harness") {
			harnessConn = this.getHarnessConnections()[0];
			if (!harnessConn) {
				throw new Error("Local harness is offline.");
			}
		}

		const taskId = prefixedId("tsk");
		const cardClientMsgId = `tcard_${taskId}`;
		const ledgerId = prefixedId("ldg");

		this.adjustQuota(globalBucket, 1);
		if (grantBucket) {
			this.adjustQuota(grantBucket, 1);
		}
		this.ctx.storage.sql.exec(
			`INSERT INTO active_leases (task_id, caller_user_id, started_at) VALUES (?, ?, ?)`,
			taskId,
			req.callerUserId,
			now,
		);
		this.ctx.storage.sql.exec(
			`INSERT INTO tasks (
				task_id, agent_id, conversation_id, trigger_message_id, task_card_client_msg_id,
				caller_user_id, owner_user_id, grant_id, transport_type, a2a_endpoint_url,
				a2a_auth_json, status, progress_text, result_summary, artifacts_json, created_at, started_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', 'Task submitted...', '', '[]', ?, ?)`,
			taskId,
			req.agentId,
			req.conversationId,
			req.triggerMessageId,
			cardClientMsgId,
			req.callerUserId,
			req.ownerUserId,
			req.grantId ?? null,
			req.transportType,
			req.a2aEndpointUrl ?? null,
			req.a2aAuth ? JSON.stringify(req.a2aAuth) : null,
			now,
			now,
		);

		// Mirror initial record to D1 for queries & ledger
		await this.env.DB.batch([
			this.env.DB.prepare(
				`INSERT INTO agent_tasks (
					task_id, agent_id, conversation_id, trigger_message_id, caller_user_id,
					status, title, progress_text, artifacts_json, created_at, started_at
				) VALUES (?, ?, ?, ?, ?, 'submitted', ?, 'Task submitted...', '[]', ?, ?)`,
			).bind(
				taskId,
				req.agentId,
				req.conversationId,
				req.triggerMessageId,
				req.callerUserId,
				req.promptText.slice(0, 80),
				now,
				now,
			),
			this.env.DB.prepare(
				`INSERT INTO usage_ledger (
					ledger_id, agent_id, grant_id, caller_user_id, task_id,
					request_units, status, created_at
				) VALUES (?, ?, ?, ?, ?, 1, 'reserved', ?)`,
			).bind(
				ledgerId,
				req.agentId,
				req.grantId ?? null,
				req.callerUserId,
				taskId,
				now,
			),
		]);

		// Insert task card in ConversationDO
		const cardMsg = await this.syncTaskCard(taskId);

		// Dispatch via selected transport
		if (req.transportType === "local_harness" && harnessConn) {
			const frame: HarnessTunnelFrame = {
				frame: "tunnel.a2a_frame",
				agent_id: req.agentId,
				trace_id: prefixedId("trc", 10),
				caller: req.caller,
				a2a: {
					jsonrpc: "2.0",
					id: taskId,
					method: "message/stream",
					params: {
						id: taskId,
						contextId: req.conversationId,
						message: {
							role: "user",
							parts: [{ kind: "text", text: req.promptText }],
						},
					},
				},
			};
			harnessConn.send(JSON.stringify(frame));
		} else if (req.transportType === "a2a" && req.a2aEndpointUrl) {
			const endpoint = req.a2aEndpointUrl;
			this.ctx.waitUntil(
				this.runRemoteA2ATask(taskId, endpoint, req).catch(async (err) => {
					await this.failTask(
						taskId,
						err instanceof Error ? err.message : String(err),
						true,
					);
				}),
			);
		}

		return {
			task_id: taskId,
			status: "submitted",
			task_card_message_id: cardMsg?.message_id,
		};
	}

	private async runRemoteA2ATask(
		taskId: string,
		endpointUrl: string,
		req: DispatchTaskRequest,
	): Promise<void> {
		const pushUrl = req.webhookBaseUrl
			? `${req.webhookBaseUrl}/api/v1/a2a/webhook/${req.agentId}/${taskId}`
			: undefined;

		const finalTask = await invokeRemoteA2A(
			endpointUrl,
			{
				taskId,
				contextId: req.conversationId,
				message: {
					role: "user",
					parts: [{ kind: "text", text: req.promptText }],
				},
				stream: true,
				pushNotificationUrl: pushUrl,
				auth: req.a2aAuth,
				allowLocal: req.allowLocalA2A,
			},
			{
				onStatusUpdate: async (evt) => {
					await this.handleA2AStatusUpdate({ ...evt, taskId });
				},
				onArtifactUpdate: async (evt) => {
					await this.handleA2AArtifactUpdate({ ...evt, taskId });
				},
			},
		);

		if (finalTask) {
			if (finalTask.artifacts?.length) {
				for (const artifact of finalTask.artifacts) {
					await this.handleA2AArtifactUpdate({
						kind: "artifact-update",
						taskId,
						artifact,
					});
				}
			}
			await this.handleA2AStatusUpdate({
				kind: "status-update",
				taskId,
				status: finalTask.status,
				final: TERMINAL_STATES.has(finalTask.status.state),
			});
		}
	}

	async handleA2AArtifactUpdate(
		evt: A2ATaskArtifactUpdateEvent,
	): Promise<void> {
		this.ensureSchema();
		const row = this.loadTask(evt.taskId);
		if (!row) return;

		let artifacts: A2AArtifact[] = [];
		try {
			artifacts = JSON.parse(row.artifacts_json) as A2AArtifact[];
		} catch {
			artifacts = [];
		}

		const idx = artifacts.findIndex(
			(a) => a.artifactId === evt.artifact.artifactId,
		);
		if (idx >= 0) {
			artifacts[idx] = evt.artifact;
		} else {
			artifacts.push(evt.artifact);
		}

		const serialized = JSON.stringify(artifacts);
		this.ctx.storage.sql.exec(
			`UPDATE tasks SET artifacts_json = ? WHERE task_id = ?`,
			serialized,
			evt.taskId,
		);
		await this.env.DB.prepare(
			`UPDATE agent_tasks SET artifacts_json = ? WHERE task_id = ?`,
		)
			.bind(serialized, evt.taskId)
			.run();
		await this.syncTaskCard(evt.taskId);
	}

	async handleA2AStatusUpdate(evt: A2ATaskStatusUpdateEvent): Promise<void> {
		this.ensureSchema();
		const row = this.loadTask(evt.taskId);
		if (!row || TERMINAL_STATES.has(row.status)) return;

		const state = evt.status.state;
		const text = extractTextFromParts(evt.status.message?.parts);
		const scMeta = evt.metadata?.stratchat;
		const isTerminal = TERMINAL_STATES.has(state);
		const now = Date.now();

		const inputTarget =
			state === "input-required"
				? (scMeta?.input_target ?? "caller_input")
				: null;
		const inputPrompt = state === "input-required" ? text : null;
		const resultSummary =
			state === "completed" ? text || row.result_summary || "Completed" : row.result_summary;
		const errorMessage =
			state === "failed" ? text || "Agent execution failed." : row.error_message;
		const progressText =
			state === "working" || state === "submitted" || state === "queued"
				? text || row.progress_text
				: row.progress_text;

		this.ctx.storage.sql.exec(
			`UPDATE tasks
			 SET status = ?, progress_text = ?, result_summary = ?, error_message = ?,
			     input_target = ?, input_prompt = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END
			 WHERE task_id = ?`,
			state,
			progressText,
			resultSummary,
			errorMessage,
			inputTarget,
			inputPrompt,
			isTerminal ? 1 : 0,
			now,
			evt.taskId,
		);

		await this.env.DB.prepare(
			`UPDATE agent_tasks
			 SET status = ?, progress_text = ?, result_summary = ?, error_message = ?,
			     finished_at = CASE WHEN ? THEN ? ELSE finished_at END
			 WHERE task_id = ?`,
		)
			.bind(
				state,
				progressText,
				resultSummary,
				errorMessage,
				isTerminal ? 1 : 0,
				now,
				evt.taskId,
			)
			.run();

		await this.syncTaskCard(evt.taskId);

		if (state === "input-required") {
			const targetUser =
				inputTarget === "owner_approval" ? row.owner_user_id : row.caller_user_id;
			await this.notifyInbox(targetUser, "task.input_required", {
				task_id: row.task_id,
				agent_id: row.agent_id,
				conversation_id: row.conversation_id,
				input_target: inputTarget,
				prompt: inputPrompt,
				approval_action: scMeta?.approval_action ?? null,
			});
			this.ctx.waitUntil(
				sendApnsPushToUser(this.env, targetUser, {
					title:
						inputTarget === "owner_approval"
							? "本机 Agent 请求审批"
							: "Agent 等待你补充信息",
					body: (inputPrompt ?? "点击查看并响应任务").slice(0, 140),
					threadId: row.conversation_id,
					data: {
						conversation_id: row.conversation_id,
						task_id: row.task_id,
						agent_id: row.agent_id,
					},
				}).catch(() => undefined),
			);
		}

		if (isTerminal) {
			this.ctx.storage.sql.exec(
				`DELETE FROM active_leases WHERE task_id = ?`,
				evt.taskId,
			);
			const durationMs = Math.max(0, now - (row.started_at ?? row.created_at));
			const usage = scMeta?.usage;
			const ledgerStatus = state === "failed" ? "refunded" : "committed";
			if (ledgerStatus === "refunded") {
				this.adjustQuota(dayBucketKey("global"), -1);
				if (row.grant_id) {
					this.adjustQuota(dayBucketKey(`grant:${row.grant_id}`), -1);
				}
			}
			await this.env.DB.prepare(
				`UPDATE usage_ledger
				 SET status = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?
				 WHERE task_id = ?`,
			)
				.bind(
					ledgerStatus,
					usage?.input_tokens ?? 0,
					usage?.output_tokens ?? 0,
					usage?.duration_ms ?? durationMs,
					evt.taskId,
				)
				.run();

			// Write final result message into the conversation timeline
			const finalBody =
				state === "completed"
					? resultSummary
					: state === "canceled"
						? "Task canceled."
						: `Task failed: ${errorMessage ?? "unknown error"}`;

			const convStub = this.env.CONVERSATIONS.get(
				this.env.CONVERSATIONS.idFromName(row.conversation_id),
			);
			await convStub.appendMessage({
				conversationId: row.conversation_id,
				clientMsgId: `tres_${evt.taskId}`,
				senderId: row.agent_id,
				senderType: "agent",
				type: "markdown",
				content: finalBody,
				metadataJson: JSON.stringify({
					task_id: row.task_id,
					task_status: state,
					artifacts: JSON.parse(row.artifacts_json || "[]"),
				}),
			});

			await this.notifyInbox(row.caller_user_id, `task.${state}`, {
				task_id: row.task_id,
				agent_id: row.agent_id,
				conversation_id: row.conversation_id,
				status: state,
				summary: finalBody.slice(0, 200),
			});

			if (state === "completed" || state === "failed") {
				this.ctx.waitUntil(
					sendApnsPushToUser(this.env, row.caller_user_id, {
						title: state === "completed" ? "Agent 任务已完成" : "Agent 任务失败",
						body: finalBody.slice(0, 140),
						threadId: row.conversation_id,
						data: {
							conversation_id: row.conversation_id,
							task_id: row.task_id,
							agent_id: row.agent_id,
						},
					}).catch(() => undefined),
				);
			}
		}
	}

	async cancelTask(taskId: string, actorUserId: string): Promise<{ status: string }> {
		this.ensureSchema();
		const row = this.loadTask(taskId);
		if (!row) throw new Error("Task not found.");
		if (actorUserId !== row.caller_user_id && actorUserId !== row.owner_user_id) {
			throw new Error("Not authorized to cancel this task.");
		}
		if (TERMINAL_STATES.has(row.status)) {
			return { status: row.status };
		}

		if (row.transport_type === "local_harness") {
			const conn = this.getHarnessConnections()[0];
			if (conn) {
				conn.send(
					JSON.stringify({
						frame: "tunnel.a2a_frame",
						agent_id: row.agent_id,
						trace_id: prefixedId("trc", 8),
						a2a: {
							jsonrpc: "2.0",
							id: `cancel_${taskId}`,
							method: "tasks/cancel",
							params: { id: taskId },
						},
					} satisfies HarnessTunnelFrame),
				);
			}
		} else if (row.a2a_endpoint_url) {
			const auth = row.a2a_auth_json
				? (JSON.parse(row.a2a_auth_json) as A2ARemoteAuth)
				: undefined;
			this.ctx.waitUntil(
				cancelRemoteA2ATask(row.a2a_endpoint_url, taskId, auth, {
					allowLocal: this.env.DEV_EXPOSE_OTP === "1",
				}).catch(() => undefined),
			);
		}

		await this.handleA2AStatusUpdate({
			kind: "status-update",
			taskId,
			status: { state: "canceled" },
			final: true,
		});
		return { status: "canceled" };
	}

	async resumeTask(
		taskId: string,
		actorUserId: string,
		input: { approved?: boolean; text?: string },
	): Promise<{ status: string }> {
		this.ensureSchema();
		const row = this.loadTask(taskId);
		if (!row) throw new Error("Task not found.");
		if (row.status !== "input-required") {
			throw new Error("Task is not waiting for input.");
		}

		if (row.input_target === "owner_approval") {
			if (actorUserId !== row.owner_user_id) {
				throw new Error("Only the agent owner can approve this action.");
			}
			if (input.approved === false) {
				return this.cancelTask(taskId, actorUserId);
			}
		} else if (actorUserId !== row.caller_user_id) {
			throw new Error("Only the task caller can provide requested input.");
		}

		const replyText =
			input.text ?? (input.approved ? "APPROVED" : "CONTINUED");

		if (row.transport_type === "local_harness") {
			const conn = this.getHarnessConnections()[0];
			if (!conn) throw new Error("Local harness is offline.");
			conn.send(
				JSON.stringify({
					frame: "tunnel.a2a_frame",
					agent_id: row.agent_id,
					trace_id: prefixedId("trc", 8),
					a2a: {
						jsonrpc: "2.0",
						id: `resume_${taskId}`,
						method: "message/stream",
						params: {
							id: taskId,
							contextId: row.conversation_id,
							message: {
								role: "user",
								parts: [{ kind: "text", text: replyText }],
								metadata: {
									stratchat: {
										resumed_by: actorUserId,
										approved: input.approved ?? true,
									},
								},
							},
						},
					},
				} satisfies HarnessTunnelFrame),
			);
		}

		await this.handleA2AStatusUpdate({
			kind: "status-update",
			taskId,
			status: {
				state: "working",
				message: {
					role: "agent",
					parts: [{ kind: "text", text: "Resumed execution..." }],
				},
			},
			final: false,
		});

		return { status: "working" };
	}

	private async failTask(
		taskId: string,
		message: string,
		_refund: boolean,
	): Promise<void> {
		await this.handleA2AStatusUpdate({
			kind: "status-update",
			taskId,
			status: {
				state: "failed",
				message: { role: "agent", parts: [{ kind: "text", text: message }] },
			},
			final: true,
		});
	}

	private loadTask(taskId: string): TaskRow | undefined {
		return this.ctx.storage.sql
			.exec<TaskRow>(`SELECT * FROM tasks WHERE task_id = ?`, taskId)
			.toArray()[0];
	}

	private async syncTaskCard(taskId: string) {
		const row = this.loadTask(taskId);
		if (!row) return null;
		const convStub = this.env.CONVERSATIONS.get(
			this.env.CONVERSATIONS.idFromName(row.conversation_id),
		);
		const summaryText =
			row.status === "completed"
				? row.result_summary || "Completed"
				: row.status === "failed"
					? row.error_message || "Failed"
					: row.status === "input-required"
						? row.input_prompt || "Waiting for input..."
						: row.progress_text || "Working...";

		return convStub.upsertTaskCard({
			conversationId: row.conversation_id,
			clientMsgId: row.task_card_client_msg_id,
			senderId: row.agent_id,
			content: summaryText,
			metadataJson: JSON.stringify({
				task_id: row.task_id,
				agent_id: row.agent_id,
				status: row.status,
				progress_text: row.progress_text,
				input_target: row.input_target,
				input_prompt: row.input_prompt,
				artifacts: JSON.parse(row.artifacts_json || "[]"),
				created_at: row.created_at,
				finished_at: row.finished_at,
			}),
		});
	}

	private async notifyInbox(
		userId: string,
		event: string,
		payload: unknown,
	): Promise<void> {
		const inbox = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(userId));
		await inbox.pushEvent(event, payload).catch(() => undefined);
	}
}
