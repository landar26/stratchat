import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
	agentGrants,
	agents,
	conversationMembers,
	conversations,
	friendships,
	users,
} from "../db/schema";
import type { AppEnv } from "../env";
import { getAuth, requireUser } from "../lib/auth";
import { makePairKey, prefixedId } from "../lib/crypto";
import { MAX_GROUP_MEMBERS, MAX_MESSAGE_LENGTH } from "../limits";

export const conversationRoutes = new Hono<AppEnv>();

conversationRoutes.use("*", requireUser);

const createDmSchema = z.object({
	peer_user_id: z.string().trim().min(1),
});

const createAgentDmSchema = z.object({
	new_thread: z.boolean().optional(),
	agent_id: z.string().trim().min(1),
});

const inviteAgentSchema = z.object({
	agent_id: z.string().trim().min(1),
});

const createGroupSchema = z.object({
	title: z.string().trim().min(1).max(80),
	member_user_ids: z.array(z.string().trim().min(1)).max(MAX_GROUP_MEMBERS - 1),
});

const addMembersSchema = z.object({
	member_user_ids: z.array(z.string().trim().min(1)).min(1).max(50),
});

const sendMessageSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	type: z.enum(["text", "markdown", "media"]).default("text"),
	content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
	metadata_json: z.string().max(4096).optional(),
});

const readSchema = z.object({
	last_read_seq: z.number().int().min(0),
});

async function assertMember(db: AppEnv["Variables"]["db"], conversationId: string, userId: string) {
	const row = await db
		.select()
		.from(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, conversationId),
				eq(conversationMembers.principalId, userId),
			),
		)
		.get();
	if (!row) {
		throw new HTTPException(403, {
			message: "You are not a member of this conversation.",
		});
	}
	return row;
}

conversationRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const memberships = await db
		.select()
		.from(conversationMembers)
		.where(
			and(
				eq(conversationMembers.principalId, auth.userId),
				eq(conversationMembers.principalType, "user"),
			),
		)
		.all();

	if (memberships.length === 0) {
		return c.json({ conversations: [] });
	}

	const convIds = memberships.map((m) => m.conversationId);
	const [convRows, allMemberRows] = await Promise.all([
		db
			.select()
			.from(conversations)
			.where(inArray(conversations.conversationId, convIds))
			.orderBy(desc(conversations.updatedAt))
			.all(),
		db
			.select()
			.from(conversationMembers)
			.where(inArray(conversationMembers.conversationId, convIds))
			.all(),
	]);

	const userIds = Array.from(
		new Set(allMemberRows.filter((m) => m.principalType === "user").map((m) => m.principalId)),
	);
	const userRows =
		userIds.length > 0
			? await db
					.select({
						userId: users.userId,
						handle: users.handle,
						displayName: users.displayName,
						avatarUrl: users.avatarUrl,
					})
					.from(users)
					.where(inArray(users.userId, userIds))
					.all()
			: [];
	const userMap = new Map(userRows.map((u) => [u.userId, u]));
	const agentIds = [
		...new Set(allMemberRows.filter((m) => m.principalType === "agent").map((m) => m.principalId)),
	];
	const agentRows = agentIds.length
		? await db
				.select({
					agentId: agents.agentId,
					handle: agents.slug,
					displayName: agents.name,
					avatarUrl: agents.avatarUrl,
				})
				.from(agents)
				.where(inArray(agents.agentId, agentIds))
		: [];
	const agentMap = new Map(agentRows.map((a) => [a.agentId, a]));
	const myReadMap = new Map(memberships.map((m) => [m.conversationId, m.lastReadSeq]));
	const hiddenThrough = new Map(memberships.map((m) => [m.conversationId, m.hiddenThroughSeq ?? -1]));

	return c.json({
		conversations: convRows.map((conv) => ({
			conversation_id: conv.conversationId,
			type: conv.type,
			title:
				conv.type === "dm_agent"
					? (agentMap.get(
							allMemberRows.find(
								(m) => m.conversationId === conv.conversationId && m.principalType === "agent",
							)?.principalId ?? "",
						)?.displayName ?? conv.title)
					: conv.title,
			latest_seq: conv.latestSeq,
			is_hidden: (hiddenThrough.get(conv.conversationId) ?? -1) >= conv.latestSeq,
			last_preview: conv.lastPreview,
			last_sender_id: conv.lastSenderId,
			unread_count:
				conv.lastSenderId === auth.userId
					? 0
					: Math.max(
							0,
							conv.latestSeq -
								Math.max(
									myReadMap.get(conv.conversationId) ?? 0,
									hiddenThrough.get(conv.conversationId) ?? -1,
								),
						),
			avatar_url: conv.avatarUrl,
			created_by: conv.createdBy,
			created_at: conv.createdAt,
			updated_at: conv.updatedAt,
			last_read_seq: myReadMap.get(conv.conversationId) ?? 0,
			members: allMemberRows
				.filter((m) => m.conversationId === conv.conversationId)
				.map((m) => {
					const u = userMap.get(m.principalId) ?? agentMap.get(m.principalId);
					return {
						principal_id: m.principalId,
						principal_type: m.principalType,
						role: m.role,
						handle: u?.handle ?? null,
						display_name: u?.displayName ?? null,
						avatar_url: u?.avatarUrl ?? null,
					};
				}),
		})),
	});
});

const visibilitySchema = z.discriminatedUnion("hidden", [
	z.object({ hidden: z.literal(true), through_seq: z.number().int().nonnegative().safe() }),
	z.object({ hidden: z.literal(false) }),
]);

conversationRoutes.post("/:conversationId/visibility", zValidator("json", visibilitySchema), async (c) => {
	const { userId } = getAuth(c);
	const id = c.req.param("conversationId");
	const change = c.req.valid("json");
	await assertMember(c.get("db"), id, userId);
	const through = change.hidden ? change.through_seq : null;
	// Never hide a message that arrived while the confirmation was open.
	const result = await c.env.DB.prepare(
		`UPDATE conversation_members SET hidden_through_seq = ?
		 WHERE conversation_id = ? AND principal_id = ? AND principal_type = 'user'
		   AND (? IS NULL OR ? = (SELECT latest_seq FROM conversations WHERE conversation_id = ?))`,
	)
		.bind(through, id, userId, through, through, id)
		.run();
	if (!result.meta.changes) {
		throw new HTTPException(409, { message: "会话有新消息，请查看后重新操作" });
	}
	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(userId));
	c.executionCtx.waitUntil(
		inbox.pushEvent("conversation.visibility", { conversation_id: id }).catch(() => {}),
	);
	return c.json({ conversation_id: id, is_hidden: change.hidden });
});

conversationRoutes.post("/dm", zValidator("json", createDmSchema), async (c) => {
	const auth = getAuth(c);
	const { peer_user_id } = c.req.valid("json");
	if (peer_user_id === auth.userId) {
		throw new HTTPException(400, { message: "Cannot DM yourself." });
	}
	const db = c.get("db");

	// Enforce friendship for human-to-human DM
	const pairKey = makePairKey(auth.userId, peer_user_id);
	const friendship = await db
		.select()
		.from(friendships)
		.where(and(eq(friendships.pairKey, pairKey), eq(friendships.status, "accepted")))
		.get();
	if (!friendship) {
		throw new HTTPException(403, {
			message: "You must be friends to start a direct message.",
		});
	}

	const dmKey = `dm_human:${pairKey}`;
	const existing = await db.select().from(conversations).where(eq(conversations.dmKey, dmKey)).get();
	if (existing) {
		return c.json({
			conversation_id: existing.conversationId,
			type: existing.type,
			created: false,
		});
	}

	const conversationId = prefixedId("cnv");
	const now = Date.now();
	await db.insert(conversations).values({
		conversationId,
		type: "dm_human",
		dmKey,
		title: null,
		avatarUrl: null,
		createdBy: auth.userId,
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(conversationMembers).values([
		{
			conversationId,
			principalId: auth.userId,
			principalType: "user",
			role: "member",
			joinedAt: now,
			lastReadSeq: 0,
		},
		{
			conversationId,
			principalId: peer_user_id,
			principalType: "user",
			role: "member",
			joinedAt: now,
			lastReadSeq: 0,
		},
	]);

	const peerInbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(peer_user_id));
	c.executionCtx.waitUntil(
		peerInbox
			.pushEvent("conversation.created", {
				conversation_id: conversationId,
				type: "dm_human",
			})
			.catch(() => undefined),
	);

	return c.json({ conversation_id: conversationId, type: "dm_human", created: true }, 201);
});

conversationRoutes.post("/agent-dm", zValidator("json", createAgentDmSchema), async (c) => {
	const auth = getAuth(c);
	const { agent_id, new_thread } = c.req.valid("json");
	const db = c.get("db");

	const agent = await db.select().from(agents).where(eq(agents.agentId, agent_id)).get();
	if (!agent) {
		throw new HTTPException(404, { message: "Agent not found." });
	}
	if (agent.status !== "active") {
		throw new HTTPException(403, {
			message: "This agent is currently disabled.",
		});
	}

	// Check access: owner always allowed; others need active grant or friends_auto
	if (agent.ownerUserId !== auth.userId) {
		const grant = await db
			.select()
			.from(agentGrants)
			.where(
				and(
					eq(agentGrants.agentId, agent_id),
					eq(agentGrants.granteeUserId, auth.userId),
					eq(agentGrants.status, "active"),
				),
			)
			.get();
		if (!grant || !grant.allowDm) {
			throw new HTTPException(403, {
				message: "You do not have an active grant to chat with this agent.",
			});
		}
	}

	const dmKey = `dm_agent:${auth.userId}:${agent_id}` + (new_thread ? ":" + prefixedId("thread") : "");
	const existing = await db.select().from(conversations).where(eq(conversations.dmKey, dmKey)).get();
	if (existing) {
		return c.json({
			conversation_id: existing.conversationId,
			type: existing.type,
			created: false,
		});
	}

	const conversationId = prefixedId("cnv");
	const now = Date.now();
	await db.insert(conversations).values({
		conversationId,
		type: "dm_agent",
		dmKey,
		title: agent.name,
		avatarUrl: agent.avatarUrl,
		createdBy: auth.userId,
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(conversationMembers).values([
		{
			conversationId,
			principalId: auth.userId,
			principalType: "user",
			role: "member",
			joinedAt: now,
			lastReadSeq: 0,
		},
		{
			conversationId,
			principalId: agent_id,
			principalType: "agent",
			role: "member",
			joinedAt: now,
			lastReadSeq: 0,
		},
	]);

	return c.json({ conversation_id: conversationId, type: "dm_agent", created: true }, 201);
});

async function notifyMembers(env: AppEnv["Bindings"], conversationId: string) {
	const { results } = await env.DB.prepare(
		"SELECT principal_id FROM conversation_members WHERE conversation_id=? AND principal_type='user'",
	)
		.bind(conversationId)
		.all<{ principal_id: string }>();
	await Promise.allSettled(
		results.map((m) =>
			env.USER_INBOX.get(env.USER_INBOX.idFromName(m.principal_id)).pushEvent("conversation.members", {
				conversation_id: conversationId,
			}),
		),
	);
}

conversationRoutes.post("/:conversationId/agents", zValidator("json", inviteAgentSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { agent_id } = c.req.valid("json");
	const db = c.get("db");

	await assertMember(db, conversationId, auth.userId);
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new HTTPException(400, {
			message: "Agents can only be invited into group conversations.",
		});
	}

	const agent = await db.select().from(agents).where(eq(agents.agentId, agent_id)).get();
	if (!agent || agent.status !== "active") throw new HTTPException(404, { message: "Agent not found." });

	if (agent.ownerUserId !== auth.userId) {
		const grant = await db
			.select()
			.from(agentGrants)
			.where(
				and(
					eq(agentGrants.agentId, agent_id),
					eq(agentGrants.granteeUserId, auth.userId),
					eq(agentGrants.status, "active"),
				),
			)
			.get();
		if (!grant || !grant.allowGroupInvite) {
			throw new HTTPException(403, {
				message: "Not authorized to invite this agent into a group.",
			});
		}
	}

	await db
		.insert(conversationMembers)
		.values({
			conversationId,
			principalId: agent_id,
			principalType: "agent",
			role: "member",
			joinedAt: Date.now(),
			lastReadSeq: 0,
		})
		.onConflictDoNothing();

	c.executionCtx.waitUntil(notifyMembers(c.env, conversationId));
	return c.json({ ok: true, conversation_id: conversationId, agent_id });
});

conversationRoutes.post("/groups", zValidator("json", createGroupSchema), async (c) => {
	const auth = getAuth(c);
	const { title, member_user_ids } = c.req.valid("json");
	const db = c.get("db");

	const uniqueOthers = Array.from(new Set(member_user_ids.filter((id) => id !== auth.userId)));

	// Verify all invited users exist
	if (uniqueOthers.length > 0) {
		const existingUsers = await db
			.select({ userId: users.userId })
			.from(users)
			.where(inArray(users.userId, uniqueOthers))
			.all();
		if (existingUsers.length !== uniqueOthers.length) {
			throw new HTTPException(400, {
				message: "One or more invited users do not exist.",
			});
		}
	}

	const conversationId = prefixedId("cnv");
	const now = Date.now();

	await db.insert(conversations).values({
		conversationId,
		type: "group",
		dmKey: null,
		title,
		avatarUrl: null,
		createdBy: auth.userId,
		createdAt: now,
		updatedAt: now,
	});

	await db.insert(conversationMembers).values([
		{
			conversationId,
			principalId: auth.userId,
			principalType: "user",
			role: "owner",
			joinedAt: now,
			lastReadSeq: 0,
		},
		...uniqueOthers.map((uid) => ({
			conversationId,
			principalId: uid,
			principalType: "user" as const,
			role: "member" as const,
			joinedAt: now,
			lastReadSeq: 0,
		})),
	]);

	for (const uid of uniqueOthers) {
		const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(uid));
		c.executionCtx.waitUntil(
			inbox
				.pushEvent("conversation.created", {
					conversation_id: conversationId,
					type: "group",
					title,
				})
				.catch(() => undefined),
		);
	}

	return c.json(
		{
			conversation_id: conversationId,
			type: "group",
			title,
			member_count: uniqueOthers.length + 1,
		},
		201,
	);
});

conversationRoutes.post("/:conversationId/members", zValidator("json", addMembersSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { member_user_ids } = c.req.valid("json");
	const db = c.get("db");

	await assertMember(db, conversationId, auth.userId);
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new HTTPException(400, {
			message: "Can only add members to group conversations.",
		});
	}

	const now = Date.now();
	const ids = [...new Set(member_user_ids)];
	const known = await db.select({ id: users.userId }).from(users).where(inArray(users.userId, ids));
	if (known.length !== ids.length) throw new HTTPException(400, { message: "用户不存在" });
	for (const uid of ids) {
		await db
			.insert(conversationMembers)
			.values({
				conversationId,
				principalId: uid,
				principalType: "user",
				role: "member",
				joinedAt: now,
				lastReadSeq: 0,
			})
			.onConflictDoNothing();
	}

	c.executionCtx.waitUntil(notifyMembers(c.env, conversationId));
	return c.json({ ok: true, conversation_id: conversationId });
});

conversationRoutes.get("/:conversationId/messages", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const sinceSeq = Math.max(0, Number.parseInt(c.req.query("since_seq") ?? "0", 10) || 0);
	const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.listMessages(conversationId, sinceSeq, limit);
	return c.json({ conversation_id: conversationId, ...res });
});

conversationRoutes.post(
	"/:conversationId/messages",
	zValidator("json", sendMessageSchema),
	async (c) => {
		const auth = getAuth(c);
		const conversationId = c.req.param("conversationId");
		const body = c.req.valid("json");
		const db = c.get("db");
		await assertMember(db, conversationId, auth.userId);

		const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
		if (body.type === "media") {
			let attachment: unknown;
			try {
				attachment = JSON.parse(body.metadata_json || "{}");
			} catch {
				throw new HTTPException(400, { message: "附件格式错误" });
			}
			const meta = z
				.object({
					key: z.string(),
					name: z.string().min(1).max(255),
					size: z
						.number()
						.int()
						.positive()
						.max(50 * 1024 * 1024),
				})
				.safeParse(attachment);
			if (
				!meta.success ||
				!meta.data.key.startsWith(`chat/${conversationId}/${auth.userId}/`) ||
				(await c.env.MEDIA.head(meta.data.key))?.size !== meta.data.size
			) {
				throw new HTTPException(400, { message: "附件未上传或文件大小不一致" });
			}
		}
		const message = await stub.appendMessage({
			conversationId,
			clientMsgId: body.client_msg_id,
			senderId: auth.userId,
			senderType: "user",
			type: body.type,
			content: body.content,
			metadataJson: body.metadata_json,
		});

		if (message.duplicate || body.type === "media") return c.json({ message }, 201);

		// Auto-dispatch to Agent if conversation is dm_agent or message @mentions an agent in a group
		const conv = await db
			.select()
			.from(conversations)
			.where(eq(conversations.conversationId, conversationId))
			.get();
		let dispatchedTask: { task_id: string; status: string } | null = null;

		if (conv) {
			const agentMembers = await db
				.select({ principalId: conversationMembers.principalId, joinedAt: conversationMembers.joinedAt })
				.from(conversationMembers)
				.where(
					and(
						eq(conversationMembers.conversationId, conversationId),
						eq(conversationMembers.principalType, "agent"),
					),
				)
				.all();

			if (agentMembers.length > 0) {
				const agentRows = await db
					.select()
					.from(agents)
					.where(
						inArray(
							agents.agentId,
							agentMembers.map((m) => m.principalId),
						),
					)
					.all();

				const mentions = new Set(
					[...body.content.toLowerCase().matchAll(/(?:^|[^a-z0-9_.@-])@([a-z0-9_.-]+)/g)].map(
						(match) => match[1],
					),
				);
				let replyId: string | null = null;
				if (body.metadata_json) {
					try {
						const ref = JSON.parse(body.metadata_json)?.reply_to;
						if (typeof ref === "string") replyId = await stub.replyAgent(ref);
					} catch {
						/* Ignore unrelated message metadata. */
					}
				}
				const targets = agentRows.filter(
					(a) => conv.type === "dm_agent" || mentions.has(a.slug.toLowerCase()) || a.agentId === replyId,
				);
				for (const targetAgent of targets) {
					if (targetAgent.status !== "active")
						return c.json({ message, agent_error: "Agent 已暂停" }, 201);
					const isOwner = targetAgent.ownerUserId === auth.userId;
					let grantId: string | null = null;
					let grantDailyLimit: number | undefined;
					let grantMonthlyLimit: number | undefined;
					let grantTotalLimit: number | undefined;
					let grantMinuteLimit: number | undefined;
					let grantMaxConcurrent: number | undefined;
					let profile: "owner" | "guest_readonly" | "guest_sandbox" = isOwner
						? "owner"
						: "guest_readonly";

					if (!isOwner) {
						const grant = await db
							.select()
							.from(agentGrants)
							.where(
								and(
									eq(agentGrants.agentId, targetAgent.agentId),
									eq(agentGrants.granteeUserId, auth.userId),
									eq(agentGrants.status, "active"),
								),
							)
							.get();
						if (!grant || (conv.type === "dm_agent" && !grant.allowDm)) {
							return c.json({ message, agent_error: "grant_required" }, 201);
						}
						grantId = grant.grantId;
						const gq = JSON.parse(grant.quotaLimitJson || "{}") as {
							total_requests?: number;
							requests_per_minute?: number;
							daily_requests?: number;
							monthly_requests?: number;
							max_concurrent?: number;
						};
						grantDailyLimit = gq.daily_requests;
						grantMonthlyLimit = gq.monthly_requests;
						grantTotalLimit = gq.total_requests;
						grantMinuteLimit = gq.requests_per_minute;
						grantMaxConcurrent = gq.max_concurrent;
						profile = (grant.harnessProfile as "guest_readonly" | "guest_sandbox") || "guest_readonly";
					}

					const globalQuota = JSON.parse(targetAgent.globalQuotaJson || "{}") as {
						total_tokens?: number;
						daily_requests?: number;
						monthly_requests?: number;
						max_concurrent?: number;
					};
					const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(targetAgent.agentId));
					try {
						dispatchedTask = await gw.dispatchTask({
							agentId: targetAgent.agentId,
							agentName: targetAgent.name,
							ownerUserId: targetAgent.ownerUserId,
							conversationId,
							triggerMessageId: message.message_id,
							callerUserId: auth.userId,
							grantId,
							transportType: targetAgent.transportType as "a2a" | "local_harness",
							a2aEndpointUrl: targetAgent.a2aEndpointUrl,
							a2aAuth: targetAgent.a2aAuthEncrypted,
							capabilities: JSON.parse(targetAgent.agentCardJson || "{}").capabilities,
							caller: {
								user_id: auth.userId,
								role: isOwner ? "owner" : "guest",
								profile,
								require_owner_approval: !isOwner,
							},
							promptText: body.content,
							context:
								conv.type === "group"
									? await stub.groupContext(
											agentMembers.find((m) => m.principalId === targetAgent.agentId)!.joinedAt,
											message.seq,
										)
									: undefined,
							globalDailyLimit: globalQuota.daily_requests,
							globalMonthlyLimit: globalQuota.monthly_requests,
							tokenLimit: globalQuota.total_tokens,
							grantTotalLimit,
							grantMinuteLimit,
							grantMonthlyLimit,
							maxConcurrent: globalQuota.max_concurrent,
							grantDailyLimit,
							grantMaxConcurrent,
							allowLocalA2A: c.env.DEV_EXPOSE_OTP === "1",
							webhookBaseUrl: new URL(c.req.url).origin,
						});
					} catch (err) {
						return c.json(
							{
								message,
								agent_error: err instanceof Error ? err.message : "Agent dispatch failed",
							},
							201,
						);
					}
				}
			}
		}

		return c.json({ message, ...(dispatchedTask ? { task: dispatchedTask } : {}) }, 201);
	},
);

conversationRoutes.post("/:conversationId/read", zValidator("json", readSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { last_read_seq } = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.markRead(conversationId, auth.userId, last_read_seq);
	return c.json({ conversation_id: conversationId, ...res });
});

conversationRoutes.get("/:conversationId/ws", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		throw new HTTPException(426, { message: "Expected WebSocket upgrade." });
	}

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-stratchat-user-id", auth.userId);
	headers.set("x-stratchat-session-id", auth.sessionId);
	headers.set("x-stratchat-device-id", auth.deviceId);
	headers.set("x-stratchat-conversation-id", conversationId);
	headers.set("x-partykit-room", conversationId);
	headers.set("x-partykit-namespace", "conversations");

	const forwarded = new Request(c.req.url, {
		method: c.req.method,
		headers,
	});
	return stub.fetch(forwarded);
});
