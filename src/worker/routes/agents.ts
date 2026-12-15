import { zValidator } from "@hono/zod-validator";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { A2AAgentCard } from "../../shared/a2a";
import { HANDLE_RE } from "../../shared/protocol";
import {
	agentGrants,
	agentShareLinks,
	agentTasks,
	agents,
	conversationMembers,
	usageLedger,
} from "../db/schema";
import type { AppEnv } from "../env";
import { discoverA2AAgentCard } from "../lib/a2a";
import { getAuth, requireUser } from "../lib/auth";
import { prefixedId, sealAuth } from "../lib/crypto";
import { validateA2AEndpointUrl } from "../lib/ssrf";

export const agentRoutes = new Hono<AppEnv>();

agentRoutes.use("*", requireUser);

const createAgentSchema = z.object({
	slug: z
		.string()
		.trim()
		.toLowerCase()
		.regex(HANDLE_RE, "Slug must be 3-32 lowercase letters, digits, _, ., -."),
	name: z.string().trim().min(1).max(80),
	description: z.string().trim().max(500).optional(),
	avatar_url: z.string().trim().url().max(512).nullable().optional(),
	transport_type: z.enum(["a2a", "local_harness"]),
	a2a_endpoint_url: z.string().trim().url().max(512).optional(),
	a2a_auth: z
		.object({
			type: z.enum(["none", "bearer", "api_key"]).default("none"),
			token: z.string().max(512).optional(),
			headerName: z.string().max(64).optional(),
		})
		.optional(),
	access_mode: z
		.enum(["private", "friends_auto", "approval_required", "share_link_auto"])
		.default("private"),
	default_quota: z
		.object({
			total_requests: z.number().int().min(1).max(100000000).nullable().optional(),
			requests_per_minute: z.number().int().min(1).max(6000).nullable().optional(),
			monthly_requests: z.number().int().min(1).max(10000000).nullable().optional(),
			daily_requests: z.number().int().min(1).max(10000).default(20),
			max_concurrent: z.number().int().min(1).max(10).default(1),
		})
		.optional(),
	global_quota: z
		.object({
			total_tokens: z.number().int().min(1).max(1000000000000).nullable().optional(),
			monthly_requests: z.number().int().min(1).max(10000000).nullable().optional(),
			daily_requests: z.number().int().min(1).max(100000).default(200),
			max_concurrent: z.number().int().min(1).max(50).default(3),
		})
		.optional(),
	skills: z
		.array(
			z.object({
				id: z.string().min(1).max(64),
				name: z.string().min(1).max(80),
				description: z.string().max(240).optional(),
			}),
		)
		.optional(),
	status: z.enum(["active", "paused"]).optional(),
});

const patchAgentSchema = z.object({
	default_quota: createAgentSchema.shape.default_quota,
	global_quota: createAgentSchema.shape.global_quota,
	name: z.string().trim().min(1).max(80).optional(),
	description: z.string().trim().max(500).nullable().optional(),
	access_mode: z.enum(["private", "friends_auto", "approval_required", "share_link_auto"]).optional(),
	status: z.enum(["active", "paused"]).optional(),
});

agentRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");
	const includeDisabled = c.req.query("include_disabled") === "1";
	const rows = await db
		.select()
		.from(agents)
		.where(eq(agents.ownerUserId, auth.userId))
		.orderBy(desc(agents.updatedAt))
		.all();

	// Local harnesses are only visible to other devices when enabled (status === "active").
	// The host desktop device can pass ?include_disabled=1 to manage its own toggle state.
	const visibleRows = rows.filter((a) => {
		if (a.transportType !== "local_harness") return true;
		if (a.status === "active") return true;
		return includeDisabled && a.hostDeviceId === auth.deviceId;
	});

	const withPresence = await Promise.all(
		visibleRows.map(async (a) => {
			const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(a.agentId));
			const presence = await gw.getPresence().catch(() => ({
				online: false,
				harness_connections: 0,
				active_tasks: 0,
			}));
			return {
				agent_id: a.agentId,
				owner_user_id: a.ownerUserId,
				host_device_id: a.hostDeviceId,
				slug: a.slug,
				name: a.name,
				description: a.description,
				avatar_url: a.avatarUrl,
				transport_type: a.transportType,
				a2a_endpoint_url: a.a2aEndpointUrl,
				agent_card: JSON.parse(a.agentCardJson || "{}"),
				access_mode: a.accessMode,
				default_quota: JSON.parse(a.defaultQuotaJson),
				global_quota: JSON.parse(a.globalQuotaJson),
				status: a.status,
				online: a.transportType === "a2a" ? a.status === "active" : presence.online,
				active_tasks: presence.active_tasks,
				created_at: a.createdAt,
				updated_at: a.updatedAt,
			};
		}),
	);

	return c.json({ agents: withPresence });
});

agentRoutes.post("/", zValidator("json", createAgentSchema), async (c) => {
	const auth = getAuth(c);
	const body = c.req.valid("json");
	const db = c.get("db");
	const now = Date.now();
	const allowLocal = c.env.DEV_EXPOSE_OTP === "1";

	let discoveredCard: A2AAgentCard = {
		name: body.name,
		description: body.description,
		capabilities: { streaming: true, pushNotifications: false },
		skills: body.skills ?? [],
	};

	if (body.transport_type === "a2a") {
		if (!body.a2a_endpoint_url) {
			throw new HTTPException(400, {
				message: "a2a_endpoint_url is required for transport_type=a2a.",
			});
		}
		try {
			validateA2AEndpointUrl(body.a2a_endpoint_url, { allowLocal });
		} catch (err) {
			throw new HTTPException(400, {
				message: err instanceof Error ? err.message : "Invalid A2A URL.",
			});
		}
		try {
			discoveredCard = await discoverA2AAgentCard(body.a2a_endpoint_url, body.a2a_auth, { allowLocal });
		} catch {
			// Allow creating even if /.well-known is temporarily unavailable; keep user-provided metadata
			discoveredCard.url = body.a2a_endpoint_url;
		}
	}

	const agentId = prefixedId("agt");
	try {
		await db.insert(agents).values({
			agentId,
			ownerUserId: auth.userId,
			hostDeviceId: body.transport_type === "local_harness" ? auth.deviceId : null,
			slug: body.slug,
			name: body.name,
			description: body.description ?? discoveredCard.description ?? null,
			avatarUrl: body.avatar_url ?? null,
			transportType: body.transport_type,
			a2aEndpointUrl: body.a2a_endpoint_url ?? null,
			a2aAuthEncrypted: body.a2a_auth ? await sealAuth(c.env.SESSION_SECRET, body.a2a_auth) : null,
			agentCardJson: JSON.stringify(discoveredCard),
			accessMode: body.access_mode,
			defaultQuotaJson: JSON.stringify(body.default_quota ?? { daily_requests: 20, max_concurrent: 1 }),
			globalQuotaJson: JSON.stringify(body.global_quota ?? { daily_requests: 200, max_concurrent: 3 }),
			status: body.status ?? "active",
			createdAt: now,
			updatedAt: now,
		});
	} catch (err) {
		if (String(err).includes("UNIQUE")) {
			return c.json({ error: "slug_taken", message: "That agent slug is already taken." }, 409);
		}
		throw err;
	}

	return c.json(
		{
			agent: {
				agent_id: agentId,
				slug: body.slug,
				name: body.name,
				transport_type: body.transport_type,
				access_mode: body.access_mode,
				status: body.status ?? "active",
				agent_card: discoveredCard,
			},
		},
		201,
	);
});

agentRoutes.patch("/:agentId", zValidator("json", patchAgentSchema), async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	if (!agentId) throw new HTTPException(400, { message: "agentId required" });
	const body = c.req.valid("json");
	const db = c.get("db");

	const existing = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!existing) {
		throw new HTTPException(404, { message: "Agent not found." });
	}

	await db
		.update(agents)
		.set({
			...(body.name !== undefined ? { name: body.name } : {}),
			...(body.description !== undefined ? { description: body.description } : {}),
			...(body.access_mode !== undefined ? { accessMode: body.access_mode } : {}),
			...(body.default_quota ? { defaultQuotaJson: JSON.stringify(body.default_quota) } : {}),
			...(body.global_quota ? { globalQuotaJson: JSON.stringify(body.global_quota) } : {}),
			...(body.status !== undefined ? { status: body.status } : {}),
			updatedAt: Date.now(),
		})
		.where(eq(agents.agentId, agentId));

	if (body.status === "paused") {
		await c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(agentId)).disconnectHarness();
	}
	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(auth.userId));
	c.executionCtx.waitUntil(inbox.pushEvent("agent.presence.changed", { agent_id: agentId }));
	return c.json({ ok: true, agent_id: agentId });
});

agentRoutes.delete("/:agentId", async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	if (!agentId) throw new HTTPException(400, { message: "agentId required" });
	const db = c.get("db");

	const existing = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!existing) {
		throw new HTTPException(404, { message: "Agent not found." });
	}
	if (existing.transportType === "local_harness") {
		throw new HTTPException(400, {
			message: "Local harnesses are managed via enable/disable toggle rather than deletion.",
		});
	}

	await db.delete(usageLedger).where(eq(usageLedger.agentId, agentId));
	await db.delete(agentTasks).where(eq(agentTasks.agentId, agentId));
	await db.delete(agentGrants).where(eq(agentGrants.agentId, agentId));
	await db.delete(agentShareLinks).where(eq(agentShareLinks.agentId, agentId));
	await db
		.delete(conversationMembers)
		.where(
			and(eq(conversationMembers.principalId, agentId), eq(conversationMembers.principalType, "agent")),
		);
	await db.delete(agents).where(eq(agents.agentId, agentId));

	return c.json({ ok: true, agent_id: agentId, deleted: true });
});

agentRoutes.get("/:agentId/harness/ws", async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	if (!agentId) throw new HTTPException(400, { message: "agentId required" });
	const db = c.get("db");

	const agent = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) {
		throw new HTTPException(404, { message: "Agent not found or not owned by you." });
	}
	if (agent.hostDeviceId !== auth.deviceId || agent.status !== "active") {
		throw new HTTPException(403, { message: "仅启用此 Agent 的宿主设备可连接" });
	}
	if (agent.transportType !== "local_harness") {
		throw new HTTPException(400, {
			message: "Only local_harness agents accept reverse tunnel connections.",
		});
	}
	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		throw new HTTPException(426, { message: "Expected WebSocket upgrade." });
	}

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(agentId));
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-stratchat-session-id", auth.sessionId);
	headers.set("x-stratchat-agent-id", agentId);
	headers.set("x-stratchat-owner-user-id", auth.userId);
	headers.set("x-stratchat-device-id", auth.deviceId);
	headers.set("x-partykit-room", agentId);
	headers.set("x-partykit-namespace", "agent-gateway");

	return gw.fetch(new Request(c.req.url, { method: c.req.method, headers }));
});
