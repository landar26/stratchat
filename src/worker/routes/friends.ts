import { ApiError, validateBody } from "../lib/errors";
import { and, eq, inArray, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { friendships, users } from "../db/schema";
import type { AppEnv } from "../env";
import { sendApnsPushToUser } from "../lib/apns";
import { getAuth, requireUser } from "../lib/auth";
import { makePairKey, prefixedId } from "../lib/crypto";

export const friendRoutes = new Hono<AppEnv>();

friendRoutes.use("*", requireUser);

const requestSchema = z
	.object({
		target_user_id: z.string().trim().min(1).optional(),
		email: z.string().trim().toLowerCase().email().optional(),
		note: z.string().trim().max(200).optional(),
	})
	.refine((d) => Boolean(d.target_user_id || d.email), {
		message: "Either target_user_id or email is required.",
	});

friendRoutes.get("/search", async (c) => {
	const auth = getAuth(c);
	const q = (c.req.query("q") ?? "").trim().toLowerCase();
	if (q.length < 2) {
		return c.json({ users: [] });
	}

	const db = c.get("db");
	const rows = await db
		.select({
			userId: users.userId,
			email: users.email,
			displayName: users.displayName,
			avatarUrl: users.avatarUrl,
		})
		.from(users)
		.where(eq(users.email, q))
		.limit(20)
		.all();

	return c.json({
		users: rows
			.filter((u) => u.userId !== auth.userId)
			.map((u) => ({
				user_id: u.userId,
				email: u.email,
				display_name: u.displayName,
				avatar_url: u.avatarUrl,
			})),
	});
});

friendRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const rows = await db
		.select()
		.from(friendships)
		.where(or(eq(friendships.requesterId, auth.userId), eq(friendships.addresseeId, auth.userId)))
		.all();

	const peerIds = Array.from(
		new Set(rows.map((r) => (r.requesterId === auth.userId ? r.addresseeId : r.requesterId))),
	);

	const peerRows =
		peerIds.length > 0
			? await db
					.select({
						userId: users.userId,
						email: users.email,
						displayName: users.displayName,
						avatarUrl: users.avatarUrl,
					})
					.from(users)
					.where(inArray(users.userId, peerIds))
					.all()
			: [];

	const peerMap = new Map(peerRows.map((u) => [u.userId, u]));

	const friends = [];
	const incoming = [];
	const outgoing = [];
	const blocked = [];

	for (const r of rows) {
		const peerId = r.requesterId === auth.userId ? r.addresseeId : r.requesterId;
		const peer = peerMap.get(peerId);
		if (!peer) continue;

		const item = {
			friendship_id: r.friendshipId,
			status: r.status,
			note: r.note,
			created_at: r.createdAt,
			updated_at: r.updatedAt,
			user: {
				user_id: peer.userId,
				email: r.status === "accepted" || r.addresseeId === auth.userId ? peer.email : null,
				display_name: peer.displayName,
				avatar_url: peer.avatarUrl,
			},
		};

		if (r.status === "blocked" && r.requesterId === auth.userId) blocked.push(item);
		if (r.status === "accepted") {
			friends.push(item);
		} else if (r.status === "pending") {
			if (r.addresseeId === auth.userId) incoming.push(item);
			else outgoing.push(item);
		}
	}

	return c.json({ friends, incoming, outgoing, blocked });
});

friendRoutes.post("/requests", validateBody(requestSchema), async (c) => {
	const auth = getAuth(c);
	const body = c.req.valid("json");
	const db = c.get("db");

	const target = body.target_user_id
		? await db.select().from(users).where(eq(users.userId, body.target_user_id)).get()
		: await db.select().from(users).where(eq(users.email, body.email!)).get();

	if (!target) {
		throw new ApiError(404, "user_missing");
	}
	if (target.userId === auth.userId) {
		throw new ApiError(400, "self_request");
	}

	const pairKey = makePairKey(auth.userId, target.userId);
	const existing = await db.select().from(friendships).where(eq(friendships.pairKey, pairKey)).get();

	const now = Date.now();
	if (existing) {
		if (existing.status === "accepted") {
			return c.json({ friendship_id: existing.friendshipId, status: "accepted" });
		}
		if (existing.status === "blocked") {
			throw new ApiError(403, "request_denied");
		}
		// If the other side already sent us a pending request, auto-accept!
		if (existing.status === "pending" && existing.requesterId === target.userId) {
			await db
				.update(friendships)
				.set({ status: "accepted", updatedAt: now })
				.where(eq(friendships.friendshipId, existing.friendshipId));
			return c.json({ friendship_id: existing.friendshipId, status: "accepted" });
		}
		// Re-open rejected request or return existing pending
		if (existing.status === "rejected") {
			await db
				.update(friendships)
				.set({
					requesterId: auth.userId,
					addresseeId: target.userId,
					status: "pending",
					note: body.note ?? null,
					updatedAt: now,
				})
				.where(eq(friendships.friendshipId, existing.friendshipId));
		}
		return c.json({ friendship_id: existing.friendshipId, status: "pending" });
	}

	const friendshipId = prefixedId("frq");
	await db.insert(friendships).values({
		friendshipId,
		requesterId: auth.userId,
		addresseeId: target.userId,
		pairKey,
		status: "pending",
		note: body.note ?? null,
		createdAt: now,
		updatedAt: now,
	});

	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(target.userId));
	c.executionCtx.waitUntil(
		Promise.allSettled([
			inbox.pushEvent("friend.request", {
				friendship_id: friendshipId,
				from_user_id: auth.userId,
				note: body.note ?? null,
			}),
			sendApnsPushToUser(c.env, target.userId, {
				kind: "friend",
				body: body.note || undefined,
				data: { friendship_id: friendshipId },
			}),
		]),
	);

	return c.json({ friendship_id: friendshipId, status: "pending" }, 201);
});

friendRoutes.post("/requests/:friendshipId/accept", async (c) => {
	const auth = getAuth(c);
	const friendshipId = c.req.param("friendshipId");
	const db = c.get("db");

	const row = await db
		.select()
		.from(friendships)
		.where(
			and(
				eq(friendships.friendshipId, friendshipId),
				eq(friendships.addresseeId, auth.userId),
				eq(friendships.status, "pending"),
			),
		)
		.get();

	if (!row) {
		throw new ApiError(404, "request_missing");
	}

	const now = Date.now();
	await db
		.update(friendships)
		.set({ status: "accepted", updatedAt: now })
		.where(eq(friendships.friendshipId, friendshipId));

	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(row.requesterId));
	c.executionCtx.waitUntil(
		inbox
			.pushEvent("friend.accepted", {
				friendship_id: friendshipId,
				user_id: auth.userId,
			})
			.catch(() => undefined),
	);

	return c.json({ friendship_id: friendshipId, status: "accepted" });
});

friendRoutes.post("/requests/:friendshipId/reject", async (c) => {
	const auth = getAuth(c);
	const friendshipId = c.req.param("friendshipId");
	const db = c.get("db");

	const row = await db
		.select()
		.from(friendships)
		.where(
			and(
				eq(friendships.friendshipId, friendshipId),
				eq(friendships.addresseeId, auth.userId),
				eq(friendships.status, "pending"),
			),
		)
		.get();

	if (!row) {
		throw new ApiError(404, "request_missing");
	}

	await db
		.update(friendships)
		.set({ status: "rejected", updatedAt: Date.now() })
		.where(eq(friendships.friendshipId, friendshipId));

	return c.json({ friendship_id: friendshipId, status: "rejected" });
});

friendRoutes.post("/:userId/block", async (c) => {
	const { userId } = getAuth(c);
	const peer = c.req.param("userId");
	const row = await c
		.get("db")
		.update(friendships)
		.set({ status: "blocked", requesterId: userId, addresseeId: peer, updatedAt: Date.now() })
		.where(and(eq(friendships.pairKey, makePairKey(userId, peer)), eq(friendships.status, "accepted")))
		.returning()
		.get();
	if (!row) throw new ApiError(404, "friend_missing");
	c.executionCtx.waitUntil(
		c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(peer)).pushEvent("friend.removed", {}),
	);
	return c.json({ blocked: true });
});

friendRoutes.delete("/:userId", async (c) => {
	const auth = getAuth(c);
	const peerId = c.req.param("userId");
	const db = c.get("db");
	const pairKey = makePairKey(auth.userId, peerId);

	const row = await db.select().from(friendships).where(eq(friendships.pairKey, pairKey)).get();
	if (row?.status === "blocked" && row.requesterId !== auth.userId) throw new ApiError(403, "request_denied");
	await db.delete(friendships).where(eq(friendships.pairKey, pairKey));
	c.executionCtx.waitUntil(
		c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(peerId)).pushEvent("friend.removed", {}),
	);
	return c.json({ removed: true });
});
