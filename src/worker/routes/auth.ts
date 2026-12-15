import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { HANDLE_RE } from "../../shared/protocol";
import { emailOtps, sessions, users } from "../db/schema";
import type { AppEnv, Env } from "../env";
import { clientIp, getAuth, requireUser } from "../lib/auth";
import {
	generateSixDigitCode,
	prefixedId,
	randomToken,
	sha256Hex,
	timingSafeEqual,
} from "../lib/crypto";
import { EmailSendError, sendLoginCodeEmail } from "../lib/email";
import { enforceRateLimit } from "../lib/ratelimit";
import { signAccessToken } from "../lib/tokens";
import {
	EMAIL_OTP_COOLDOWN_MS,
	EMAIL_OTP_MAX_ATTEMPTS,
	EMAIL_OTP_TTL_MS,
	RATE_MAX_EMAIL_SEND_ADDR,
	RATE_MAX_EMAIL_SEND_IP,
	RATE_MAX_EMAIL_VERIFY,
	REFRESH_TOKEN_TTL_MS,
} from "../limits";

export const authRoutes = new Hono<AppEnv>();

const sendSchema = z.object({
	email: z.string().trim().toLowerCase().email().max(254),
});

const verifySchema = z.object({
	email: z.string().trim().toLowerCase().email().max(254),
	code: z
		.string()
		.trim()
		.regex(/^\d{6}$/, "Please enter the 6-digit code."),
	device_id: z.string().trim().min(4).max(128).optional(),
	platform: z.enum(["ios", "macos", "web", "android", "windows", "linux", "cli"]).default("web"),
	device_name: z.string().trim().max(80).optional(),
});

const refreshSchema = z.object({
	refresh_token: z.string().trim().min(16).max(256),
});

const profileSchema = z.object({
	handle: z
		.string()
		.trim()
		.toLowerCase()
		.regex(HANDLE_RE, "Handle must be 3-32 chars (lowercase letters, digits, _, ., -).")
		.optional(),
	display_name: z.string().trim().min(1).max(64).optional(),
	avatar_url: z.string().trim().url().max(512).nullable().optional(),
});

function isReviewBypass(env: Env, email: string): boolean {
	const reviewEmail = env.REVIEW_EMAIL?.trim().toLowerCase();
	const reviewOtp = env.REVIEW_OTP?.trim();
	return Boolean(reviewEmail && reviewOtp && email === reviewEmail);
}

authRoutes.post("/email/send", zValidator("json", sendSchema), async (c) => {
	enforceRateLimit(`auth:send:ip:${clientIp(c)}`, RATE_MAX_EMAIL_SEND_IP);
	const { email } = c.req.valid("json");
	enforceRateLimit(`auth:send:email:${email}`, RATE_MAX_EMAIL_SEND_ADDR);

	if (isReviewBypass(c.env, email)) {
		return c.json({
			sent: true,
			cooldown_seconds: Math.ceil(EMAIL_OTP_COOLDOWN_MS / 1000),
		});
	}

	const db = c.get("db");
	const now = Date.now();
	const recent = await db
		.select({ createdAt: emailOtps.createdAt })
		.from(emailOtps)
		.where(eq(emailOtps.email, email))
		.orderBy(desc(emailOtps.createdAt))
		.limit(1)
		.get();

	if (recent && now - recent.createdAt < EMAIL_OTP_COOLDOWN_MS) {
		const retryAfter = Math.ceil((EMAIL_OTP_COOLDOWN_MS - (now - recent.createdAt)) / 1000);
		return c.json(
			{
				error: "cooldown_active",
				message: `Please wait ${retryAfter} seconds before requesting another code.`,
				retry_after: retryAfter,
			},
			429,
		);
	}

	const otpId = prefixedId("otp");
	const code = generateSixDigitCode();
	const codeHash = await sha256Hex(`${email}:${code}`);

	await db.insert(emailOtps).values({
		otpId,
		email,
		codeHash,
		attempts: 0,
		expiresAt: now + EMAIL_OTP_TTL_MS,
		createdAt: now,
	});

	let deliveredVia: "resend" | "dev_log";
	try {
		const res = await sendLoginCodeEmail(c.env, email, code);
		deliveredVia = res.deliveredVia;
	} catch (err) {
		await db.delete(emailOtps).where(eq(emailOtps.otpId, otpId));
		if (err instanceof EmailSendError) {
			throw new HTTPException(err.status as 502 | 503, {
				message: err.message,
			});
		}
		throw err;
	}

	return c.json({
		sent: true,
		cooldown_seconds: Math.ceil(EMAIL_OTP_COOLDOWN_MS / 1000),
		...(deliveredVia === "dev_log" && c.env.DEV_EXPOSE_OTP === "1" ? { dev_code: code } : {}),
	});
});

authRoutes.post("/email/verify", zValidator("json", verifySchema), async (c) => {
	enforceRateLimit(`auth:verify:ip:${clientIp(c)}`, RATE_MAX_EMAIL_VERIFY);
	const { email, code, platform, device_name } = c.req.valid("json");
	const deviceId = c.req.valid("json").device_id ?? prefixedId("dev");
	const db = c.get("db");
	const now = Date.now();

	const reviewAccepted = isReviewBypass(c.env, email) && code === c.env.REVIEW_OTP?.trim();

	if (!reviewAccepted) {
		const otp = await db
			.select()
			.from(emailOtps)
			.where(eq(emailOtps.email, email))
			.orderBy(desc(emailOtps.createdAt))
			.limit(1)
			.get();

		if (!otp || otp.expiresAt < now || otp.attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
			return c.json(
				{
					error: "invalid_code",
					message: "Verification code is invalid or expired.",
				},
				400,
			);
		}

		const providedHash = await sha256Hex(`${email}:${code}`);
		const enc = new TextEncoder();
		if (!timingSafeEqual(enc.encode(providedHash), enc.encode(otp.codeHash))) {
			await db
				.update(emailOtps)
				.set({ attempts: otp.attempts + 1 })
				.where(eq(emailOtps.otpId, otp.otpId));
			return c.json(
				{
					error: "invalid_code",
					message: "Verification code is invalid or expired.",
				},
				400,
			);
		}

		await db.delete(emailOtps).where(eq(emailOtps.email, email));
	}

	// Upsert user by email
	let user = await db.select().from(users).where(eq(users.email, email)).get();

	if (!user) {
		const userId = prefixedId("usr");
		await db.insert(users).values({
			userId,
			email,
			handle: null,
			displayName: email.split("@")[0].slice(0, 32),
			avatarUrl: null,
			createdAt: now,
			lastLoginAt: now,
		});
		user = await db.select().from(users).where(eq(users.userId, userId)).get();
	} else {
		await db.update(users).set({ lastLoginAt: now }).where(eq(users.userId, user.userId));
	}
	if (!user) throw new Error("Failed to load user after upsert.");

	const sessionId = prefixedId("ses");
	const refreshToken = randomToken(32);
	const refreshTokenHash = await sha256Hex(refreshToken);

	await db.insert(sessions).values({
		sessionId,
		userId: user.userId,
		deviceId,
		platform,
		deviceName: device_name ?? null,
		refreshTokenHash,
		expiresAt: now + REFRESH_TOKEN_TTL_MS,
		createdAt: now,
		lastSeen: now,
	});

	const access = await signAccessToken(c.env.SESSION_SECRET, {
		sub: user.userId,
		sid: sessionId,
		did: deviceId,
	});

	const activeSessions = await listActiveSessions(db, user.userId, sessionId);

	return c.json({
		user: {
			user_id: user.userId,
			email: user.email,
			handle: user.handle,
			display_name: user.displayName,
			avatar_url: user.avatarUrl,
		},
		needs_profile_setup: !user.handle,
		access_token: access.token,
		expires_at: access.expiresAt,
		refresh_token: refreshToken,
		session_id: sessionId,
		device_id: deviceId,
		sessions: activeSessions,
	});
});

authRoutes.post("/refresh", zValidator("json", refreshSchema), async (c) => {
	const { refresh_token } = c.req.valid("json");
	const db = c.get("db");
	const now = Date.now();
	const tokenHash = await sha256Hex(refresh_token);

	const session = await db
		.select()
		.from(sessions)
		.where(and(eq(sessions.refreshTokenHash, tokenHash), isNull(sessions.revokedAt)))
		.get();

	if (!session || session.expiresAt < now) {
		throw new HTTPException(401, {
			message: "Refresh token invalid or expired.",
		});
	}

	const nextRefresh = randomToken(32);
	const nextHash = await sha256Hex(nextRefresh);

	const rotated = await db
		.update(sessions)
		.set({
			refreshTokenHash: nextHash,
			expiresAt: now + REFRESH_TOKEN_TTL_MS,
			lastSeen: now,
		})
		.where(
			and(
				eq(sessions.sessionId, session.sessionId),
				eq(sessions.refreshTokenHash, tokenHash),
				isNull(sessions.revokedAt),
			),
		)
		.returning({ id: sessions.sessionId })
		.get();
	if (!rotated) throw new HTTPException(401, { message: "Refresh token already used." });

	const access = await signAccessToken(c.env.SESSION_SECRET, {
		sub: session.userId,
		sid: session.sessionId,
		did: session.deviceId,
	});

	return c.json({
		access_token: access.token,
		expires_at: access.expiresAt,
		refresh_token: nextRefresh,
	});
});

authRoutes.get("/me", requireUser, async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const user = await db.select().from(users).where(eq(users.userId, auth.userId)).get();
	if (!user) throw new HTTPException(404, { message: "User not found." });

	const activeSessions = await listActiveSessions(db, auth.userId, auth.sessionId);

	return c.json({
		user: {
			user_id: user.userId,
			email: user.email,
			handle: user.handle,
			display_name: user.displayName,
			avatar_url: user.avatarUrl,
		},
		needs_profile_setup: !user.handle,
		sessions: activeSessions,
	});
});

authRoutes.patch("/profile", requireUser, zValidator("json", profileSchema), async (c) => {
	const auth = getAuth(c);
	const body = c.req.valid("json");
	const db = c.get("db");

	const patch: Partial<typeof users.$inferInsert> = {};
	if (body.handle !== undefined) patch.handle = body.handle;
	if (body.display_name !== undefined) patch.displayName = body.display_name;
	if (body.avatar_url !== undefined) patch.avatarUrl = body.avatar_url;

	if (Object.keys(patch).length > 0) {
		try {
			await db.update(users).set(patch).where(eq(users.userId, auth.userId));
		} catch (err) {
			if (String(err).includes("UNIQUE")) {
				return c.json({ error: "handle_taken", message: "That handle is already taken." }, 409);
			}
			throw err;
		}
	}

	const updated = await db.select().from(users).where(eq(users.userId, auth.userId)).get();

	return c.json({
		user: updated
			? {
					user_id: updated.userId,
					email: updated.email,
					handle: updated.handle,
					display_name: updated.displayName,
					avatar_url: updated.avatarUrl,
				}
			: null,
	});
});

async function disconnectDevice(env: Env, userId: string, sessionId: string) {
	const inbox = env.USER_INBOX.get(env.USER_INBOX.idFromName(userId));
	const [, chats, agents] = await Promise.all([
		inbox.disconnectSession(sessionId).catch(() => undefined),
		env.DB.prepare(
			"SELECT conversation_id FROM conversation_members WHERE principal_type='user' AND principal_id=?",
		)
			.bind(userId)
			.all<{ conversation_id: string }>(),
		env.DB.prepare(
			"SELECT agent_id FROM agents WHERE owner_user_id=? AND transport_type='local_harness'",
		)
			.bind(userId)
			.all<{ agent_id: string }>(),
	]);
	const close = [
		...agents.results.map(
			({ agent_id: id }) =>
				() =>
					env.AGENT_GATEWAY.get(env.AGENT_GATEWAY.idFromName(id)).disconnectHarness(sessionId),
		),
		...chats.results.map(
			({ conversation_id: id }) =>
				() =>
					env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(id)).disconnectSession(sessionId),
		),
	];
	for (let i = 0; i < close.length; i += 20)
		await Promise.allSettled(close.slice(i, i + 20).map((fn) => fn()));
}

authRoutes.post("/logout", requireUser, async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");
	const now = Date.now();

	await db
		.update(sessions)
		.set({ revokedAt: now, apnsToken: null })
		.where(eq(sessions.sessionId, auth.sessionId));

	c.executionCtx.waitUntil(disconnectDevice(c.env, auth.userId, auth.sessionId));

	return c.json({ logged_out: true });
});

authRoutes.delete("/sessions/:sessionId", requireUser, async (c) => {
	const auth = getAuth(c);
	const targetId = c.req.param("sessionId");
	if (!targetId) {
		throw new HTTPException(400, { message: "sessionId is required." });
	}
	const db = c.get("db");

	const revoked = await db
		.update(sessions)
		.set({ revokedAt: Date.now(), apnsToken: null })
		.where(and(eq(sessions.sessionId, targetId), eq(sessions.userId, auth.userId)))
		.returning({ id: sessions.sessionId })
		.get();
	if (!revoked) throw new HTTPException(404, { message: "未找到该设备" });

	c.executionCtx.waitUntil(disconnectDevice(c.env, auth.userId, targetId));

	return c.json({ revoked: true, session_id: targetId });
});

async function listActiveSessions(
	db: AppEnv["Variables"]["db"],
	userId: string,
	currentSessionId: string,
) {
	const rows = await db
		.select()
		.from(sessions)
		.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
		.orderBy(desc(sessions.lastSeen))
		.all();

	return rows
		.filter((r) => r.expiresAt > Date.now())
		.map((r) => ({
			session_id: r.sessionId,
			device_id: r.deviceId,
			platform: r.platform,
			device_name: r.deviceName,
			is_current: r.sessionId === currentSessionId,
			last_seen: r.lastSeen,
			created_at: r.createdAt,
		}));
}
