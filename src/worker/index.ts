import { mediaRoutes } from "./routes/media";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import * as schema from "./db/schema";
import { AgentGatewayDO } from "./do/AgentGatewayDO";
import { ConversationDO } from "./do/ConversationDO";
import { UserInboxDO } from "./do/UserInboxDO";
import type { AppEnv } from "./env";
import { getAuth, requireUser } from "./lib/auth";
import { a2aWebhookRoutes } from "./routes/a2a-webhook";
import { agentRoutes } from "./routes/agents";
import { authRoutes } from "./routes/auth";
import { conversationRoutes } from "./routes/conversations";
import { deviceRoutes } from "./routes/devices";
import { friendRoutes } from "./routes/friends";
import { grantRoutes } from "./routes/grants";
import { escapeHtml, resolvePublicAgent, shareRoutes } from "./routes/shares";
import { taskRoutes } from "./routes/tasks";

const app = new Hono<AppEnv>();

app.use("/api/*", cors());

app.use("/api/*", async (c, next) => {
	c.set("db", drizzle(c.env.DB, { schema }));
	await next();
});

app.onError((err, c) => {
	if (err instanceof HTTPException) {
		return c.json(
			{
				error: "http_error",
				status: err.status,
				message: err.message,
			},
			err.status,
		);
	}
	console.error("unhandled_worker_error", err);
	return c.json(
		{
			error: "internal_error",
			message: "An unexpected server error occurred.",
		},
		500,
	);
});

app.get("/api/v1/health", (c) => c.json({ ok: true, service: "stratchat", ts: Date.now() }));

app.route("/api/v1/auth", authRoutes);
app.route("/api/v1/media", mediaRoutes);
app.route("/api/v1/devices", deviceRoutes);
app.route("/api/v1/friends", friendRoutes);
app.route("/api/v1/conversations", conversationRoutes);
app.route("/api/v1/agents", agentRoutes);
app.route("/api/v1/tasks", taskRoutes);
app.route("/api/v1/a2a/webhook", a2aWebhookRoutes);
app.route("/api/v1", shareRoutes);
app.route("/api/v1", grantRoutes);

// Apple Universal Links (AASA) for /a/:slug Agent Share Links
app.get("/.well-known/apple-app-site-association", (c) => {
	const teamId = c.env.APPLE_TEAM_ID?.trim() || c.env.APNS_TEAM_ID?.trim() || "U26MT4R2WR";
	const bundleId = c.env.APNS_BUNDLE_ID?.trim() || "com.nbtxy.stratchat";
	return c.json({
		applinks: {
			details: [
				{
					appIDs: [
						`${teamId}.${bundleId}`,
						`${teamId}.${c.env.APNS_MAC_BUNDLE_ID || "com.nbtxy.stratchat.mac"}`,
					],
					components: [{ "/": "/a/*", comment: "StratChat Agent Share Card" }, { "/": "/u/*" }],
				},
			],
		},
	});
});

app.get("/u/:handle", (c) => {
	const handle = c.req.param("handle");
	if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(handle)) return c.notFound();
	return c.redirect(`/web/u/${handle}`);
});

// Public SSR OpenGraph landing page for Agent Share Links (/a/:slug?t=...)
app.get("/a/:slug", async (c) => {
	const db = drizzle(c.env.DB, { schema });
	const slug = c.req.param("slug");
	const token = c.req.query("t");
	const resolved = await resolvePublicAgent(db, c.env, slug, token);
	if (!resolved) {
		return c.html(
			"<!doctype html><html><body style='font-family:-apple-system,sans-serif;padding:48px;text-align:center'><h2>Agent 不存在或链接已失效</h2></body></html>",
			404,
		);
	}

	const title = escapeHtml(`${resolved.name} — StratChat Agent`);
	const desc = escapeHtml(
		resolved.description ||
			`由 ${resolved.owner?.display_name || resolved.owner?.handle || "StratChat 用户"} 分享的个人 Agent`,
	);
	const statusBadge = resolved.online ? "在线" : "离线";
	const transportBadge = resolved.transport_type === "local_harness" ? "本机 Harness" : "A2A Agent";
	const ownerLabel = escapeHtml(
		resolved.owner?.handle ? `@${resolved.owner.handle}` : resolved.owner?.display_name || "StratChat",
	);

	return c.html(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <meta name="referrer" content="no-referrer" />
  <meta property="og:image" content="${escapeHtml(new URL(c.req.url).origin)}/og-icon.png" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${desc}" />
  <meta property="og:type" content="website" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; }
    .card { max-width: 480px; margin: 40px auto; background: #fff; border-radius: 20px; padding: 28px; box-shadow: 0 10px 30px rgba(15,23,42,.08); }
    .badges { display: flex; gap: 8px; margin-bottom: 12px; font-size: 12px; }
    .badge { padding: 4px 10px; border-radius: 999px; background: #eff6ff; color: #1d4ed8; font-weight: 600; }
    .badge.online { background: #ecfdf5; color: #047857; }
    h1 { margin: 0 0 8px; font-size: 24px; }
    p { color: #475569; line-height: 1.6; }
    .meta { font-size: 13px; color: #64748b; margin-top: 16px; }
    .cta { display: inline-block; margin-top: 20px; background: #0f172a; color: #fff; text-decoration: none; padding: 12px 20px; border-radius: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badges">
      <span class="badge ${resolved.online ? "online" : ""}">${statusBadge}</span>
      <span class="badge">${transportBadge}</span>
    </div>
    <h1>${escapeHtml(resolved.name)}</h1>
    <p>${desc}</p>
    <div class="meta">归属者：${ownerLabel} · 标识：@${escapeHtml(resolved.slug)}</div>
    <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:20px;">
      <a class="cta" style="margin-top:0" href="stratchat://a/${escapeHtml(slug)}${token ? `?t=${encodeURIComponent(token)}` : ""}">在 StratChat App 中打开</a>
      <a class="cta" style="margin-top:0;background:#fff;color:#0f172a;border:1px solid #cbd5e1" href="/web/a/${escapeHtml(slug)}${token ? `?t=${encodeURIComponent(token)}` : ""}">在网页版直接体验</a>
    </div>
  </div>
</body>
</html>`);
});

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

// Fallback to SPA static assets
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export { ConversationDO, UserInboxDO, AgentGatewayDO };
export default app;
