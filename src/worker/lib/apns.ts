import { importPKCS8, SignJWT } from "jose";
import type { Env } from "../env";
import { IOS_BUNDLE_ID, MAC_BUNDLE_ID } from "./apple";

export interface ApnsPushPayload {
	kind: "friend" | "message";
	title?: string;
	body?: string;
	category?: string;
	threadId?: string;
	data?: Record<string, string>;
}

let cachedJwt: { token: string; expiresAt: number } | null = null;

async function getApnsJwt(env: Env): Promise<string | null> {
	const pem = env.APNS_KEY_PEM?.trim();
	const keyId = env.APNS_KEY_ID?.trim();
	const teamId = env.APNS_TEAM_ID?.trim();
	if (!pem || !keyId || !teamId) return null;

	const now = Date.now();
	if (cachedJwt && cachedJwt.expiresAt > now + 60_000) {
		return cachedJwt.token;
	}

	const normalizedPem = pem.replace(/\\n/g, "\n");
	const privateKey = await importPKCS8(normalizedPem, "ES256");
	const iat = Math.floor(now / 1000);
	const token = await new SignJWT({})
		.setProtectedHeader({ alg: "ES256", kid: keyId })
		.setIssuer(teamId)
		.setIssuedAt(iat)
		.sign(privateKey);

	// APNs provider tokens are valid up to 60 min; cache for 45 min
	cachedJwt = { token, expiresAt: now + 45 * 60 * 1000 };
	return token;
}

/**
 * Sends APNs push notifications to all active iOS/macOS sessions for `userId`
 * that have registered an `apns_token`. Silently no-ops when APNs secrets are unset.
 */
export async function sendApnsPushToUser(
	env: Env,
	userId: string,
	payload: ApnsPushPayload,
): Promise<{ sent: number; skipped: boolean }> {
	const jwt = await getApnsJwt(env).catch(() => null);
	if (!jwt) {
		return { sent: 0, skipped: true };
	}

	const { results } = await env.DB.prepare(
		`SELECT session_id, platform, apns_token, apns_env, language,
		        EXISTS (SELECT 1 FROM inbox_presence WHERE user_id = sessions.user_id) AS online
		 FROM sessions
		 WHERE user_id = ? AND revoked_at IS NULL AND apns_token IS NOT NULL AND expires_at > ?`,
	)
		.bind(userId, Date.now())
		.all<{
			online: number;
			session_id: string;
			platform: string;
			apns_token: string;
			apns_env: string | null;
			language: "zh-Hans" | "zh-Hant" | "en";
		}>();

	if (results.length === 0) {
		return { sent: 0, skipped: false };
	}

	const foreground = new Set<string>();
	if (results[0].online) {
		const inbox = env.USER_INBOX.get(env.USER_INBOX.idFromName(userId));
		for (const session of await inbox.foregroundSessions().catch(() => [])) foreground.add(session);
	}
	const notification = (language: "zh-Hans" | "zh-Hant" | "en") => {
		const [message, friend, prompt] = {
			"zh-Hans": ["收到新消息", "收到新的好友申请", "打开 StratChat 查看好友申请"],
			"zh-Hant": ["收到新訊息", "收到新的交友邀請", "開啟 StratChat 查看交友邀請"],
			en: ["New message", "New friend request", "Open StratChat to review the request."],
		}[language];
		return JSON.stringify({
			aps: {
				alert: {
					title: payload.title ?? (payload.kind === "friend" ? friend : message),
					body: payload.body ?? prompt,
				},
				sound: "default",
				...(payload.category ? { category: payload.category } : {}),
				...(payload.threadId ? { "thread-id": payload.threadId } : {}),
			},
			...(payload.data ?? {}),
		});
	};
	let sent = 0;
	await Promise.allSettled(
		results.map(async (row) => {
			if (foreground.has(row.session_id)) return;
			const topic =
				row.platform === "macos"
					? env.MAC_BUNDLE_ID?.trim() || MAC_BUNDLE_ID
					: env.IOS_BUNDLE_ID?.trim() || IOS_BUNDLE_ID;
			const host =
				row.apns_env === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
			const res = await fetch(`${host}/3/device/${row.apns_token}`, {
				method: "POST",
				headers: {
					authorization: `bearer ${jwt}`,
					"apns-topic": topic,
					"apns-push-type": "alert",
					"apns-priority": "10",
					"content-type": "application/json",
				},
				body: notification(row.language),
			});

			if (res.ok) {
				sent += 1;
			} else if (res.status === 410 || res.status === 400) {
				// Stale or invalid device token: clean up so we don't keep retrying
				await env.DB.prepare(`UPDATE sessions SET apns_token = NULL WHERE session_id = ?`)
					.bind(row.session_id)
					.run()
					.catch(() => undefined);
			}
		}),
	);

	return { sent, skipped: false };
}
