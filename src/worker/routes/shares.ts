import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { agentShareLinks, agents, conversationMembers, users } from "../db/schema";
import type { AppEnv } from "../env";
import { getAuth, requireUser } from "../lib/auth";
import { prefixedId, randomToken, sha256Hex } from "../lib/crypto";

export const shareRoutes = new Hono<AppEnv>();

const createShareLinkSchema = z.object({
	slug: z
		.string()
		.trim()
		.toLowerCase()
		.regex(/^[a-z0-9][a-z0-9_-]{2,40}$/)
		.optional(),
	auto_approve: z.boolean().optional(),
	allow_group_invite: z.boolean().default(false),
	total_requests: z.number().int().min(1).max(100000000).nullable().optional(),
	requests_per_minute: z.number().int().min(1).max(6000).nullable().optional(),
	monthly_requests: z.number().int().min(1).max(10000000).nullable().optional(),
	daily_requests: z.number().int().min(1).max(10000).default(10),
	max_concurrent: z.number().int().min(1).max(10).default(1),
	max_claims: z.number().int().min(1).max(100000).nullable().optional(),
	expires_in_hours: z
		.number()
		.int()
		.min(1)
		.max(24 * 365)
		.nullable()
		.optional(),
});

const shareToConversationSchema = z.object({
	agent_id: z.string().trim().min(1),
	share_url: z.string().trim().url().max(512).optional(),
	note: z.string().trim().max(240).optional(),
});

// Authenticated owner endpoints: manage share links for an Agent
shareRoutes.post(
	"/agents/:agentId/share-links",
	requireUser,
	zValidator("json", createShareLinkSchema),
	async (c) => {
		const auth = getAuth(c);
		const agentId = c.req.param("agentId");
		if (!agentId) throw new HTTPException(400, { message: "agentId required" });
		const body = c.req.valid("json");
		const db = c.get("db");

		const agent = await db
			.select()
			.from(agents)
			.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
			.get();
		if (!agent) {
			throw new HTTPException(404, { message: "Agent not found." });
		}
		if (agent.status !== "active") {
			throw new HTTPException(400, {
				message: "Enable this agent before creating a share link.",
			});
		}

		const autoApprove = body.auto_approve ?? agent.accessMode === "share_link_auto";
		const linkId = prefixedId("lnk");
		const slug = body.slug ?? `${agent.slug}-${prefixedId("s", 6).slice(2).toLowerCase()}`;
		const rawToken = randomToken(18);
		const tokenHash = await sha256Hex(rawToken);
		const now = Date.now();
		const expiresAt = body.expires_in_hours ? now + body.expires_in_hours * 3600 * 1000 : null;

		const quotaTemplate = {
			daily_requests: body.daily_requests,
			monthly_requests: body.monthly_requests,
			total_requests: body.total_requests,
			requests_per_minute: body.requests_per_minute,
			max_concurrent: body.max_concurrent,
		};

		try {
			await db.insert(agentShareLinks).values({
				linkId,
				agentId,
				slug,
				tokenHash,
				autoApprove: autoApprove ? 1 : 0,
				allowGroupInvite: body.allow_group_invite ? 1 : 0,
				quotaTemplateJson: JSON.stringify(quotaTemplate),
				maxClaims: body.max_claims ?? null,
				currentClaims: 0,
				expiresAt,
				revokedAt: null,
				createdAt: now,
			});
		} catch (err) {
			if (String(err).includes("UNIQUE")) {
				return c.json({ error: "slug_taken", message: "Share link slug already in use." }, 409);
			}
			throw err;
		}

		const origin = new URL(c.req.url).origin;
		const url = `${origin}/a/${slug}?t=${rawToken}`;

		return c.json(
			{
				link: {
					link_id: linkId,
					agent_id: agentId,
					slug,
					token: rawToken,
					url,
					auto_approve: autoApprove,
					allow_group_invite: body.allow_group_invite,
					quota_template: quotaTemplate,
					max_claims: body.max_claims ?? null,
					current_claims: 0,
					expires_at: expiresAt,
					created_at: now,
				},
			},
			201,
		);
	},
);

shareRoutes.get("/agents/:agentId/share-links", requireUser, async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	if (!agentId) throw new HTTPException(400, { message: "agentId required" });
	const db = c.get("db");

	const agent = await db
		.select({ agentId: agents.agentId })
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) throw new HTTPException(404, { message: "Agent not found." });

	const rows = await db
		.select()
		.from(agentShareLinks)
		.where(eq(agentShareLinks.agentId, agentId))
		.orderBy(desc(agentShareLinks.createdAt))
		.all();

	const origin = new URL(c.req.url).origin;
	return c.json({
		links: rows.map((r) => ({
			link_id: r.linkId,
			agent_id: r.agentId,
			slug: r.slug,
			public_url: `${origin}/a/${r.slug}`,
			auto_approve: Boolean(r.autoApprove),
			allow_group_invite: Boolean(r.allowGroupInvite),
			quota_template: JSON.parse(r.quotaTemplateJson || "{}"),
			max_claims: r.maxClaims,
			current_claims: r.currentClaims,
			expires_at: r.expiresAt,
			revoked_at: r.revokedAt,
			created_at: r.createdAt,
		})),
	});
});

shareRoutes.delete("/agents/:agentId/share-links/:linkId", requireUser, async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	const linkId = c.req.param("linkId");
	if (!agentId || !linkId) {
		throw new HTTPException(400, { message: "agentId and linkId required" });
	}
	const db = c.get("db");

	const agent = await db
		.select({ agentId: agents.agentId })
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) throw new HTTPException(404, { message: "Agent not found." });

	await db
		.update(agentShareLinks)
		.set({ revokedAt: Date.now() })
		.where(
			and(
				eq(agentShareLinks.linkId, linkId),
				eq(agentShareLinks.agentId, agentId),
				isNull(agentShareLinks.revokedAt),
			),
		);

	return c.json({ revoked: true, link_id: linkId });
});

// Share an Agent Card directly into any DM or Group conversation
shareRoutes.post(
	"/conversations/:conversationId/share-agent",
	requireUser,
	zValidator("json", shareToConversationSchema),
	async (c) => {
		const auth = getAuth(c);
		const conversationId = c.req.param("conversationId");
		if (!conversationId) {
			throw new HTTPException(400, { message: "conversationId required" });
		}
		const body = c.req.valid("json");
		const db = c.get("db");

		const member = await db
			.select()
			.from(conversationMembers)
			.where(
				and(
					eq(conversationMembers.conversationId, conversationId),
					eq(conversationMembers.principalId, auth.userId),
				),
			)
			.get();
		if (!member) {
			throw new HTTPException(403, { message: "Not a conversation member." });
		}

		const agent = await db.select().from(agents).where(eq(agents.agentId, body.agent_id)).get();
		if (!agent || agent.status !== "active")
			throw new HTTPException(404, { message: "Agent not found." });
		if (body.share_url) {
			const url = new URL(body.share_url);
			const preview = await resolvePublicAgent(
				db,
				c.env,
				url.pathname.slice(3),
				url.searchParams.get("t"),
			);
			if (
				url.origin !== new URL(c.req.url).origin ||
				!url.pathname.startsWith("/a/") ||
				preview?.agent_id !== agent.agentId ||
				(preview.share_link && !preview.share_link.token_valid)
			) {
				throw new HTTPException(400, { message: "分享链接已失效或与名片不匹配" });
			}
		}

		const owner = await db
			.select({
				handle: users.handle,
				displayName: users.displayName,
			})
			.from(users)
			.where(eq(users.userId, agent.ownerUserId))
			.get();

		const origin = new URL(c.req.url).origin;
		const cardMeta = {
			agent_id: agent.agentId,
			slug: agent.slug,
			name: agent.name,
			description: agent.description ?? "",
			transport_type: agent.transportType,
			access_mode: agent.accessMode,
			owner_handle: owner?.handle ?? null,
			owner_name: owner?.displayName ?? null,
			share_url: body.share_url ?? `${origin}/a/${agent.slug}`,
			default_quota: JSON.parse(agent.defaultQuotaJson || "{}"),
			agent_card: JSON.parse(agent.agentCardJson || "{}"),
		};

		const convStub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
		const message = await convStub.appendMessage({
			conversationId,
			clientMsgId: `acard_${prefixedId("c", 10)}`,
			senderId: auth.userId,
			senderType: "user",
			type: "agent_card",
			content: body.note?.trim() || `推荐 Agent：${agent.name}`,
			metadataJson: JSON.stringify(cardMeta),
		});

		return c.json({ message, card: cardMeta }, 201);
	},
);

// Public Agent Card lookup by agent slug OR share link slug
export async function resolvePublicAgent(
	db: AppEnv["Variables"]["db"],
	env: AppEnv["Bindings"],
	slug: string,
	rawToken?: string | null,
) {
	let link = await db.select().from(agentShareLinks).where(eq(agentShareLinks.slug, slug)).get();

	let agent = link
		? await db.select().from(agents).where(eq(agents.agentId, link.agentId)).get()
		: await db.select().from(agents).where(eq(agents.slug, slug)).get();

	if (!agent || agent.status !== "active") return null;

	const owner = await db
		.select({
			userId: users.userId,
			handle: users.handle,
			displayName: users.displayName,
			avatarUrl: users.avatarUrl,
		})
		.from(users)
		.where(eq(users.userId, agent.ownerUserId))
		.get();

	const gw = env.AGENT_GATEWAY.get(env.AGENT_GATEWAY.idFromName(agent.agentId));
	const presence = await gw.getPresence().catch(() => ({
		online: false,
		harness_connections: 0,
		active_tasks: 0,
	}));

	let tokenValid = false;
	let linkActive = false;
	if (link) {
		const now = Date.now();
		const notRevoked = !link.revokedAt;
		const notExpired = !link.expiresAt || link.expiresAt > now;
		const hasClaims = link.maxClaims === null || link.currentClaims < link.maxClaims;
		linkActive = notRevoked && notExpired && hasClaims;
		if (linkActive && rawToken) {
			const h = await sha256Hex(rawToken);
			tokenValid = h === link.tokenHash;
		}
	}

	return {
		agent_id: agent.agentId,
		slug: agent.slug,
		name: agent.name,
		description: agent.description,
		avatar_url: agent.avatarUrl,
		transport_type: agent.transportType,
		access_mode: agent.accessMode,
		status: agent.status,
		online: agent.transportType === "a2a" ? agent.status === "active" : presence.online,
		default_quota: JSON.parse(agent.defaultQuotaJson || "{}"),
		agent_card: JSON.parse(agent.agentCardJson || "{}"),
		owner: owner
			? {
					user_id: owner.userId,
					handle: owner.handle,
					display_name: owner.displayName,
					avatar_url: owner.avatarUrl,
				}
			: null,
		share_link: link
			? {
					link_id: link.linkId,
					slug: link.slug,
					active: linkActive,
					token_valid: tokenValid,
					auto_approve: Boolean(link.autoApprove),
					allow_group_invite: Boolean(link.allowGroupInvite),
					quota_template: JSON.parse(link.quotaTemplateJson || "{}"),
				}
			: null,
	};
}

shareRoutes.get("/public/agents/:slug", async (c) => {
	const slug = c.req.param("slug");
	const token = c.req.query("t");
	const resolved = await resolvePublicAgent(c.get("db"), c.env, slug, token);
	if (!resolved) {
		throw new HTTPException(404, { message: "Agent or share link not found." });
	}
	return c.json({ agent: resolved });
});

export function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}
