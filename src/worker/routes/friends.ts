import { zValidator } from "@hono/zod-validator";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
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
		handle: z.string().trim().toLowerCase().min(3).max(32).optional(),
		note: z.string().trim().max(200).optional(),
	})
	.refine((d) => Boolean(d.target_user_id || d.handle), {
		message: "Either target_user_id or handle is required.",
	});

friendRoutes.get("/search", async (c) => {
	const auth = getAuth(c);
	const q = (c.req.query("q") ?? "").trim().toLowerCase().replace(/^@/, "");
	if (q.length < 2) {
		return c.json({ users: [] });
	}

	const db = c.get("db");
	const rows = await db
		.select({
			userId: users.userId,
			handle: users.handle,
			displayName: users.displayName,
			avatarUrl: users.avatarUrl,
		})
		.from(users)
		.where(or(like(users.handle, `${q}%`), eq(users.email, q)))
		.limit(20)
		.all();

	return c.json({
		users: rows
			.filter((u) => u.userId !== auth.userId)
			.map((u) => ({
				user_id: u.userId,
				handle: u.handle,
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
						handle: users.handle,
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
				handle: peer.handle,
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

friendRoutes.post("/requests", zValidator("json", requestSchema), async (c) => {
	const auth = getAuth(c);
	const body = c.req.valid("json");
	const db = c.get("db");

	const target = body.target_user_id
		? await db.select().from(users).where(eq(users.userId, body.target_user_id)).get()
		: await db.select().from(users).where(eq(users.handle, body.handle!)).get();

	if (!target) {
		throw new HTTPException(404, { message: "Target user not found." });
	}
	if (target.userId === auth.userId) {
		throw new HTTPException(400, { message: "Cannot add yourself as a friend." });
	}

	const pairKey = makePairKey(auth.userId, target.userId);
	const existing = await db.select().from(friendships).where(eq(friendships.pairKey, pairKey)).get();

	const now = Date.now();
	if (existing) {
		if (existing.status === "accepted") {
			return c.json({ friendship_id: existing.friendshipId, status: "accepted" });
		}
		if (existing.status === "blocked") {
			throw new HTTPException(403, { message: "Cannot send friend request." });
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
				title: "收到新的好友申请",
				body: body.note || "打开 StratChat 查看并同意好友申请",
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
		throw new HTTPException(404, { message: "Pending friend request not found." });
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
		throw new HTTPException(404, { message: "Pending friend request not found." });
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
	if (!row) throw new HTTPException(404, { message: "好友不存在" });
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
	if (row?.status === "blocked" && row.requesterId !== auth.userId) throw new HTTPException(403);
	await db.delete(friendships).where(eq(friendships.pairKey, pairKey));
	c.executionCtx.waitUntil(
		c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(peerId)).pushEvent("friend.removed", {}),
	);
	return c.json({ removed: true });
});
