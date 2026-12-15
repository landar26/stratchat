import { zValidator } from "@hono/zod-validator";
import { AwsV4Signer } from "aws4fetch";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { AppEnv, Env } from "../env";
import { getAuth, requireUser } from "../lib/auth";
import { prefixedId } from "../lib/crypto";

export const mediaRoutes = new Hono<AppEnv>();
const maximum = 50 * 1024 * 1024;
const secret = (env: Env) => new TextEncoder().encode("media/" + env.SESSION_SECRET);

export async function mediaURL(
	env: Env,
	origin: string,
	key: string,
	method: "PUT" | "GET",
	size?: number,
) {
	if (method === "PUT" && (!size || size < 1 || size > maximum || !Number.isSafeInteger(size)))
		throw new HTTPException(413, { message: "文件大小须在 1 字节到 50 MB 之间" });
	if (env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
		const url = new URL(
			`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET || "stratchat-media"}/${key}`,
		);
		url.searchParams.set("X-Amz-Expires", "300");
		if (method === "GET") url.searchParams.set("response-content-disposition", "attachment");
		const signed = await new AwsV4Signer({
			method,
			url: url.href,
			signQuery: true,
			allHeaders: true,
			region: "auto",
			service: "s3",
			accessKeyId: env.R2_ACCESS_KEY_ID,
			secretAccessKey: env.R2_SECRET_ACCESS_KEY,
			headers: size ? { "content-length": String(size) } : {},
		}).sign();
		return signed.url.toString();
	}
	if (env.DEV_EXPOSE_OTP !== "1") throw new HTTPException(503, { message: "尚未配置 R2 直传凭据" });
	const ticket = await new SignJWT({ key, method, size })
		.setProtectedHeader({ alg: "HS256" })
		.setAudience("media")
		.setExpirationTime("5m")
		.sign(secret(env));
	return `${origin}/api/v1/media/local?ticket=${ticket}`;
}

async function member(env: Env, cid: string, uid: string) {
	const allowed = await env.DB.prepare(
		"SELECT 1 FROM conversation_members WHERE conversation_id=? AND principal_id=? AND principal_type='user'",
	)
		.bind(cid, uid)
		.first();
	if (!allowed) throw new HTTPException(403, { message: "无此会话的访问权限" });
}

mediaRoutes.post(
	"/upload",
	requireUser,
	zValidator(
		"json",
		z.object({
			conversation_id: z.string().regex(/^cnv_[a-zA-Z0-9_-]+$/),
			name: z.string().min(1).max(255),
			size: z.number().int().positive().max(maximum),
		}),
	),
	async (c) => {
		const { conversation_id: cid, name, size } = c.req.valid("json");
		const { userId } = getAuth(c);
		await member(c.env, cid, userId);
		const file = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-90);
		const key = `chat/${cid}/${userId}/${prefixedId("file")}_${file}`;
		const url = await mediaURL(c.env, new URL(c.req.url).origin, key, "PUT", size);
		return c.json({ url, key, size, name });
	},
);

mediaRoutes.post(
	"/download",
	requireUser,
	zValidator(
		"json",
		z.object({
			key: z
				.string()
				.regex(/^(chat|artifacts)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/)
				.max(512),
		}),
	),
	async (c) => {
		const { key } = c.req.valid("json");
		const [kind, id] = key.split("/");
		const { userId } = getAuth(c);
		if (kind === "chat") await member(c.env, id, userId);
		else {
			const allowed = await c.env.DB.prepare(
				`SELECT 1 FROM agent_tasks t JOIN agents a ON t.agent_id=a.agent_id
			WHERE t.task_id=? AND (t.caller_user_id=? OR a.owner_user_id=?)`,
			)
				.bind(id, userId, userId)
				.first();
			if (!allowed) throw new HTTPException(403, { message: "无权读取此任务产物" });
		}
		if (!(await c.env.MEDIA.head(key))) throw new HTTPException(404, { message: "文件不存在" });
		return c.json({ url: await mediaURL(c.env, new URL(c.req.url).origin, key, "GET") });
	},
);

// Local integration tests use the R2 binding. Production clients only receive S3 signed URLs.
mediaRoutes.on(["GET", "PUT"], "/local", async (c) => {
	if (c.env.DEV_EXPOSE_OTP !== "1") return c.notFound();
	const signed = await jwtVerify(c.req.query("ticket") || "", secret(c.env), {
		algorithms: ["HS256"],
		audience: "media",
	}).catch(() => null);
	const data = signed?.payload;
	if (!data || typeof data.key !== "string" || data.method !== c.req.method)
		return c.json({ error: "invalid_ticket" }, 403);
	if (data.method === "PUT") {
		if (!c.req.raw.body || Number(c.req.header("content-length")) !== data.size)
			return c.json({ error: "invalid_length" }, 400);
		await c.env.MEDIA.put(data.key, c.req.raw.body);
		return c.json({ ok: true });
	}
	const file = await c.env.MEDIA.get(data.key);
	if (!file) return c.notFound();
	return new Response(file.body, {
		headers: {
			"content-type": "application/octet-stream",
			"content-disposition": "attachment",
			"x-content-type-options": "nosniff",
		},
	});
});
