import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { agentGrants, agentShareLinks, agents, friendships, usageLedger, users } from "../db/schema";
import type { AppEnv } from "../env";
import { sendApnsPushToUser } from "../lib/apns";
import { getAuth, requireUser } from "../lib/auth";
import { makePairKey, prefixedId, sha256Hex } from "../lib/crypto";

export const grantRoutes = new Hono<AppEnv>();

grantRoutes.use("/grants/*", requireUser);

const requestGrantSchema = z.object({
	share_slug: z.string().trim().optional(),
	share_token: z.string().trim().optional(),
	note: z.string().trim().max(300).optional(),
});

const decideGrantSchema = z.object({
	decision: z.enum(["approve", "reject"]),
	allow_group_invite: z.boolean().optional(),
	allow_dm: z.boolean().optional(),
	total_requests: z.number().int().min(1).max(100000000).nullable().optional(),
	requests_per_minute: z.number().int().min(1).max(6000).nullable().optional(),
	monthly_requests: z.number().int().min(1).max(10000000).nullable().optional(),
	harness_profile: z.enum(["guest_readonly", "guest_sandbox"]).optional(),
	daily_requests: z.number().int().min(1).max(10000).optional(),
	max_concurrent: z.number().int().min(1).max(10).optional(),
});

grantRoutes.post(
	"/agents/:agentId/grants/request",
	zValidator("json", requestGrantSchema),
	async (c) => {
		const auth = getAuth(c);
		const agentId = c.req.param("agentId");
		if (!agentId) throw new HTTPException(400, { message: "agentId required" });
		const body = c.req.valid("json");
		const db = c.get("db");
		const now = Date.now();

		const agent = await db.select().from(agents).where(eq(agents.agentId, agentId)).get();
		if (!agent || agent.status !== "active") {
			throw new HTTPException(404, { message: "Agent not found." });
		}
		if (agent.ownerUserId === auth.userId) {
			return c.json({ status: "owner", message: "You own this agent." });
		}

		// Check if user already has an active grant
		const existing = await db
			.select()
			.from(agentGrants)
			.where(and(eq(agentGrants.agentId, agentId), eq(agentGrants.granteeUserId, auth.userId)))
			.get();
		if (existing?.status === "active") {
			return c.json({
				grant_id: existing.grantId,
				status: "active",
				quota_limit: JSON.parse(existing.quotaLimitJson || "{}"),
			});
		}

		if (existing?.status === "pending") return c.json({ grant_id: existing.grantId, status: "pending" });
		let autoApprove = false;
		let allowGroupInvite = false;
		let sourceLinkId: string | null = null;
		let quotaLimitJson = agent.defaultQuotaJson || '{"daily_requests":20,"max_concurrent":1}';

		// 1. Share link token evaluation
		if (body.share_token) {
			const tokenHash = await sha256Hex(body.share_token);
			const link = await db
				.select()
				.from(agentShareLinks)
				.where(
					and(
						eq(agentShareLinks.agentId, agentId),
						eq(agentShareLinks.tokenHash, tokenHash),
						isNull(agentShareLinks.revokedAt),
					),
				)
				.get();

			if (!link) {
				throw new HTTPException(400, {
					message: "Share link is invalid or has been revoked.",
				});
			}
			if (link.expiresAt && link.expiresAt < now) {
				throw new HTTPException(400, { message: "Share link has expired." });
			}
			if (link.maxClaims !== null && link.currentClaims >= link.maxClaims) {
				throw new HTTPException(409, {
					message: "Share link has reached its maximum claim limit.",
				});
			}

			// Atomically increment claims if under cap
			const updated = await db
				.update(agentShareLinks)
				.set({ currentClaims: sql`${agentShareLinks.currentClaims} + 1` })
				.where(
					and(
						eq(agentShareLinks.linkId, link.linkId),
						isNull(agentShareLinks.revokedAt),
						link.maxClaims !== null
							? sql`${agentShareLinks.currentClaims} < ${link.maxClaims}`
							: sql`1 = 1`,
					),
				)
				.returning({ linkId: agentShareLinks.linkId })
				.get();
			if (!updated) {
				throw new HTTPException(409, {
					message: "Share link claim limit reached.",
				});
			}

			sourceLinkId = link.linkId;
			autoApprove = Boolean(link.autoApprove);
			allowGroupInvite = Boolean(link.allowGroupInvite);
			quotaLimitJson = link.quotaTemplateJson || quotaLimitJson;
		} else if (agent.accessMode === "private" || agent.accessMode === "share_link_auto") {
			throw new HTTPException(403, {
				message: "This agent is private and requires a valid share link.",
			});
		} else if (agent.accessMode === "friends_auto") {
			const pairKey = makePairKey(auth.userId, agent.ownerUserId);
			const fr = await db
				.select()
				.from(friendships)
				.where(and(eq(friendships.pairKey, pairKey), eq(friendships.status, "accepted")))
				.get();
			if (fr) {
				autoApprove = true;
			}
		}

		// A revoked user must obtain fresh owner consent, even with an old auto link.
		if (existing?.status === "revoked" || existing?.status === "rejected") autoApprove = false;
		const nextStatus = autoApprove ? "active" : "pending";
		const grantId = existing?.grantId ?? prefixedId("grt");

		if (existing) {
			await db
				.update(agentGrants)
				.set({
					sourceLinkId,
					status: nextStatus,
					allowGroupInvite: allowGroupInvite ? 1 : 0,
					quotaLimitJson,
					requestNote: body.note ?? null,
					updatedAt: now,
				})
				.where(eq(agentGrants.grantId, grantId));
		} else {
			await db.insert(agentGrants).values({
				grantId,
				agentId,
				granteeUserId: auth.userId,
				sourceLinkId,
				status: nextStatus,
				allowGroupInvite: allowGroupInvite ? 1 : 0,
				harnessProfile: "guest_readonly",
				quotaLimitJson,
				requestNote: body.note ?? null,
				createdAt: now,
				updatedAt: now,
			});
		}

		if (nextStatus === "pending") {
			const ownerInbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(agent.ownerUserId));
			c.executionCtx.waitUntil(
				Promise.allSettled([
					ownerInbox.pushEvent("agent.grant.requested", {
						grant_id: grantId,
						agent_id: agentId,
						agent_name: agent.name,
						grantee_user_id: auth.userId,
						note: body.note ?? null,
					}),
					sendApnsPushToUser(c.env, agent.ownerUserId, {
						title: `${agent.name} 收到使用申请`,
						body: body.note || "有好友申请使用你的 Agent，点击审批。",
						data: { grant_id: grantId, agent_id: agentId },
					}),
				]),
			);
		}

		return c.json(
			{
				grant_id: grantId,
				agent_id: agentId,
				status: nextStatus,
				allow_group_invite: allowGroupInvite,
				quota_limit: JSON.parse(quotaLimitJson),
			},
			201,
		);
	},
);

grantRoutes.get("/grants/incoming", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const myAgents = await db
		.select({ agentId: agents.agentId, name: agents.name, slug: agents.slug })
		.from(agents)
		.where(eq(agents.ownerUserId, auth.userId))
		.all();
	if (myAgents.length === 0) return c.json({ grants: [] });

	const agentMap = new Map(myAgents.map((a) => [a.agentId, a]));
	const rows = await db
		.select()
		.from(agentGrants)
		.where(
			inArray(
				agentGrants.agentId,
				myAgents.map((a) => a.agentId),
			),
		)
		.orderBy(desc(agentGrants.updatedAt))
		.all();

	const granteeIds = Array.from(new Set(rows.map((r) => r.granteeUserId)));
	const userRows =
		granteeIds.length > 0
			? await db
					.select({
						userId: users.userId,
						handle: users.handle,
						displayName: users.displayName,
					})
					.from(users)
					.where(inArray(users.userId, granteeIds))
					.all()
			: [];
	const userMap = new Map(userRows.map((u) => [u.userId, u]));

	return c.json({
		grants: rows.map((r) => {
			const ag = agentMap.get(r.agentId);
			const u = userMap.get(r.granteeUserId);
			return {
				grant_id: r.grantId,
				agent_id: r.agentId,
				agent_name: ag?.name ?? "",
				agent_slug: ag?.slug ?? "",
				grantee_user_id: r.granteeUserId,
				grantee_handle: u?.handle ?? null,
				grantee_display_name: u?.displayName ?? null,
				status: r.status,
				allow_dm: Boolean(r.allowDm),
				allow_group_invite: Boolean(r.allowGroupInvite),
				harness_profile: r.harnessProfile,
				quota_limit: JSON.parse(r.quotaLimitJson || "{}"),
				request_note: r.requestNote,
				created_at: r.createdAt,
				updated_at: r.updatedAt,
			};
		}),
	});
});

grantRoutes.get("/grants/mine", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const rows = await db
		.select()
		.from(agentGrants)
		.where(eq(agentGrants.granteeUserId, auth.userId))
		.orderBy(desc(agentGrants.updatedAt))
		.all();
	if (rows.length === 0) return c.json({ grants: [] });

	const agentRows = await db
		.select()
		.from(agents)
		.where(
			inArray(
				agents.agentId,
				rows.map((r) => r.agentId),
			),
		)
		.all();
	const agentMap = new Map(agentRows.map((a) => [a.agentId, a]));

	return c.json({
		grants: rows
			.filter((r) => agentMap.get(r.agentId)?.status === "active")
			.map((r) => {
				const ag = agentMap.get(r.agentId);
				return {
					grant_id: r.grantId,
					agent_id: r.agentId,
					agent_name: ag?.name ?? "",
					agent_slug: ag?.slug ?? "",
					status: r.status,
					allow_dm: Boolean(r.allowDm),
					allow_group_invite: Boolean(r.allowGroupInvite),
					quota_limit: JSON.parse(r.quotaLimitJson || "{}"),
					updated_at: r.updatedAt,
				};
			}),
	});
});

grantRoutes.post("/grants/:grantId/decide", zValidator("json", decideGrantSchema), async (c) => {
	const auth = getAuth(c);
	const grantId = c.req.param("grantId");
	if (!grantId) throw new HTTPException(400, { message: "grantId required" });
	const body = c.req.valid("json");
	const db = c.get("db");

	const grant = await db.select().from(agentGrants).where(eq(agentGrants.grantId, grantId)).get();
	if (!grant) throw new HTTPException(404, { message: "Grant not found." });

	const agent = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, grant.agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) {
		throw new HTTPException(403, { message: "Only the agent owner can decide grants." });
	}

	const currentQuota = JSON.parse(grant.quotaLimitJson || "{}") as {
		total_requests?: number | null;
		requests_per_minute?: number | null;
		monthly_requests?: number | null;
		daily_requests?: number;
		max_concurrent?: number;
	};
	const nextQuota = {
		total_requests:
			body.total_requests === undefined ? currentQuota.total_requests : body.total_requests,
		requests_per_minute:
			body.requests_per_minute === undefined
				? currentQuota.requests_per_minute
				: body.requests_per_minute,
		monthly_requests:
			body.monthly_requests === undefined ? currentQuota.monthly_requests : body.monthly_requests,
		daily_requests: body.daily_requests ?? currentQuota.daily_requests ?? 20,
		max_concurrent: body.max_concurrent ?? currentQuota.max_concurrent ?? 1,
	};
	const nextStatus = body.decision === "approve" ? "active" : "rejected";

	await db
		.update(agentGrants)
		.set({
			status: nextStatus,
			allowGroupInvite:
				body.allow_group_invite !== undefined
					? body.allow_group_invite
						? 1
						: 0
					: grant.allowGroupInvite,
			allowDm: body.allow_dm === undefined ? grant.allowDm : Number(body.allow_dm),
			harnessProfile: body.harness_profile ?? grant.harnessProfile,
			quotaLimitJson: JSON.stringify(nextQuota),
			updatedAt: Date.now(),
		})
		.where(eq(agentGrants.grantId, grantId));

	const granteeInbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(grant.granteeUserId));
	c.executionCtx.waitUntil(
		Promise.allSettled([
			granteeInbox.pushEvent("agent.grant.updated", {
				grant_id: grantId,
				agent_id: agent.agentId,
				agent_name: agent.name,
				status: nextStatus,
				quota_limit: nextQuota,
			}),
			...(nextStatus === "active"
				? [
						sendApnsPushToUser(c.env, grant.granteeUserId, {
							title: `${agent.name} 已批准使用`,
							body: `现在可以与 ${agent.name} 对话（每日额度 ${nextQuota.daily_requests} 次）。`,
							data: { agent_id: agent.agentId, grant_id: grantId },
						}),
					]
				: []),
		]),
	);

	return c.json({
		grant_id: grantId,
		status: nextStatus,
		quota_limit: nextQuota,
	});
});

grantRoutes.post("/grants/:grantId/revoke", async (c) => {
	const auth = getAuth(c);
	const grantId = c.req.param("grantId");
	if (!grantId) throw new HTTPException(400, { message: "grantId required" });
	const db = c.get("db");

	const grant = await db.select().from(agentGrants).where(eq(agentGrants.grantId, grantId)).get();
	if (!grant) throw new HTTPException(404, { message: "Grant not found." });

	const agent = await db
		.select({ agentId: agents.agentId, name: agents.name })
		.from(agents)
		.where(and(eq(agents.agentId, grant.agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) {
		throw new HTTPException(403, { message: "Only the agent owner can revoke grants." });
	}

	await db
		.update(agentGrants)
		.set({ status: "revoked", updatedAt: Date.now() })
		.where(eq(agentGrants.grantId, grantId));

	const granteeInbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(grant.granteeUserId));
	c.executionCtx.waitUntil(
		granteeInbox
			.pushEvent("agent.grant.updated", {
				grant_id: grantId,
				agent_id: agent.agentId,
				status: "revoked",
			})
			.catch(() => undefined),
	);

	return c.json({ grant_id: grantId, status: "revoked" });
});

grantRoutes.get("/agents/:agentId/usage", async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	if (!agentId) throw new HTTPException(400, { message: "agentId required" });
	const db = c.get("db");

	const agent = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) throw new HTTPException(404, { message: "Agent not found." });

	const ledgerRows = await db
		.select()
		.from(usageLedger)
		.where(eq(usageLedger.agentId, agentId))
		.orderBy(desc(usageLedger.createdAt))
		.limit(100)
		.all();

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(agentId));
	const liveQuota = await gw.getQuotaSummary().catch(() => ({
		global_used_today: 0,
		active_tasks: 0,
		per_grant_used_today: {},
	}));

	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let committedRequests = 0;
	for (const r of ledgerRows) {
		if (r.status === "committed") {
			committedRequests += r.requestUnits;
			totalInputTokens += r.inputTokens;
			totalOutputTokens += r.outputTokens;
		}
	}

	return c.json({
		agent_id: agentId,
		global_quota: JSON.parse(agent.globalQuotaJson || "{}"),
		live: liveQuota,
		summary: {
			committed_requests: committedRequests,
			total_input_tokens: totalInputTokens,
			total_output_tokens: totalOutputTokens,
		},
		recent_events: ledgerRows.slice(0, 30).map((r) => ({
			ledger_id: r.ledgerId,
			grant_id: r.grantId,
			caller_user_id: r.callerUserId,
			task_id: r.taskId,
			request_units: r.requestUnits,
			input_tokens: r.inputTokens,
			output_tokens: r.outputTokens,
			duration_ms: r.durationMs,
			status: r.status,
			created_at: r.createdAt,
		})),
	});
});
