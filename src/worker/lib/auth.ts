import { and, eq, isNull } from "drizzle-orm";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { sessions } from "../db/schema";
import type { AppEnv, AuthContext } from "../env";
import { extractBearer, verifyAccessToken } from "./tokens";

export async function requireUser(
	c: Context<AppEnv>,
	next: Next,
): Promise<Response | void> {
	const raw = extractBearer(c.req.raw);
	const claims = await verifyAccessToken(c.env.SESSION_SECRET, raw);
	if (!claims) {
		throw new HTTPException(401, { message: "Unauthorized or expired token." });
	}

	const db = c.get("db");
	const session = await db
		.select({
			sessionId: sessions.sessionId,
			userId: sessions.userId,
			deviceId: sessions.deviceId,
			expiresAt: sessions.expiresAt,
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.sessionId, claims.sid),
				eq(sessions.userId, claims.sub),
				isNull(sessions.revokedAt),
			),
		)
		.get();

	if (!session || session.expiresAt < Date.now()) {
		throw new HTTPException(401, { message: "Session revoked or expired." });
	}

	const auth: AuthContext = {
		userId: session.userId,
		sessionId: session.sessionId,
		deviceId: session.deviceId,
	};
	c.set("auth", auth);
	await next();
}

export function getAuth(c: Context<AppEnv>): AuthContext {
	const auth = c.get("auth");
	if (!auth) {
		throw new HTTPException(401, { message: "Unauthorized." });
	}
	return auth;
}

export function clientIp(c: Context<AppEnv>): string {
	return (
		c.req.header("cf-connecting-ip") ??
		c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
		"127.0.0.1"
	);
}
