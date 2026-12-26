import { DurableObject } from "cloudflare:workers";
import { ApiError } from "./lib/errors";
import { mediaRoutes } from "./routes/media";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import * as schema from "./db/schema";
import { ConversationDO } from "./do/ConversationDO";
import { UserInboxDO } from "./do/UserInboxDO";
import type { AppEnv } from "./env";
import { IOS_BUNDLE_ID, MAC_BUNDLE_ID } from "./lib/apple";
import { getAuth, requireUser } from "./lib/auth";
import { authRoutes } from "./routes/auth";
import { conversationRoutes } from "./routes/conversations";
import { deviceRoutes } from "./routes/devices";
import { friendRoutes } from "./routes/friends";

const app = new Hono<AppEnv>();

app.use("/api/*", cors());

app.use("/api/*", async (c, next) => {
	c.set("db", drizzle(c.env.DB, { schema }));
	await next();
});

app.onError((err, c) => {
	if (err instanceof HTTPException) {
		const code = err instanceof ApiError ? err.code : "invalid_request";
		const retry_after = err instanceof ApiError ? err.retryAfter : undefined;
		return c.json({ code, error: code, retry_after }, err.status);
	}
	console.error("unhandled_worker_error", err);
	return c.json({ code: "internal_error", error: "internal_error" }, 500);
});

app.get("/api/v1/health", (c) => c.json({ ok: true, service: "stratchat", ts: Date.now() }));

app.route("/api/v1/auth", authRoutes);
app.route("/api/v1/media", mediaRoutes);
app.route("/api/v1/devices", deviceRoutes);
app.route("/api/v1/friends", friendRoutes);
app.route("/api/v1/conversations", conversationRoutes);
app.get("/.well-known/apple-app-site-association", (c) => {
	const teamId = c.env.APPLE_TEAM_ID?.trim() || c.env.APNS_TEAM_ID?.trim() || "";
	const iosBundleId = c.env.IOS_BUNDLE_ID?.trim() || IOS_BUNDLE_ID;
	const macBundleId = c.env.MAC_BUNDLE_ID?.trim() || MAC_BUNDLE_ID;
	return c.json({
		applinks: {
			details: teamId
				? [
						{
							appIDs: [`${teamId}.${iosBundleId}`, `${teamId}.${macBundleId}`],
							components: [{ "/": "/u/*" }],
						},
					]
				: [],
		},
	});
});

app.get("/u/invite", (c) => c.redirect("/web/u/invite"));
app.get("/u/group", (c) => c.redirect("/web/u/group"));

// Authenticated UserInbox WebSocket endpoint
app.get("/api/v1/inbox/ws", requireUser, async (c) => {
	const auth = getAuth(c);
	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		throw new HTTPException(426, { message: "Expected WebSocket upgrade." });
	}
	const stub = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(auth.userId));
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-stratchat-user-id", auth.userId);
	headers.set("x-stratchat-session-id", auth.sessionId);
	headers.set("x-stratchat-device-id", auth.deviceId);
	headers.set("x-partykit-room", auth.userId);
	headers.set("x-partykit-namespace", "user-inbox");

	return stub.fetch(new Request(c.req.url, { method: c.req.method, headers }));
});

app.all("/api/*", (c) => c.json({ code: "not_found", error: "not_found" }, 404));

// Fallback to SPA static assets
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

// Keep the original v1 namespace and its stored data without exposing the old chat route.
export class Chat extends DurableObject {}

export { ConversationDO, UserInboxDO };
export default app;
