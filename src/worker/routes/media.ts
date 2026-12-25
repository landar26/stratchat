import { MAX_THUMBNAIL_BYTES } from "../limits";
import { ApiError, validateBody } from "../lib/errors";
import { AwsV4Signer } from "aws4fetch";
import { Hono } from "hono";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { AppEnv, Env } from "../env";
import { getAuth, requireUser } from "../lib/auth";
import { prefixedId } from "../lib/crypto";

export const mediaRoutes = new Hono<AppEnv>();
const maximum = 50 * 1024 * 1024;
const secret = (env: Env) => new TextEncoder().encode("media/" + env.SESSION_SECRET);

export async function mediaURL(env: Env, origin: string, key: string, method: "PUT" | "GET", size?: number) {
	if (method === "PUT" && (!size || size < 1 || size > maximum || !Number.isSafeInteger(size)))
		throw new ApiError(413, "invalid_size");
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
	if (env.DEV_EXPOSE_OTP !== "1") throw new ApiError(503, "internal_error");
	const ticket = await new SignJWT({ key, method, size })
		.setProtectedHeader({ alg: "HS256" })
		.setAudience("media")
		.setExpirationTime("5m")
		.sign(secret(env));
	return `${origin}/api/v1/media/local?ticket=${ticket}`;
}

async function member(env: Env, cid: string, uid: string) {
	const allowed = await env.DB.prepare(
		"SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=?",
	)
		.bind(cid, uid)
		.first();
	if (!allowed) throw new ApiError(403, "forbidden");
}

mediaRoutes.post(
	"/upload",
	requireUser,
	validateBody(
		z.object({
			conversation_id: z.string().regex(/^cnv_[a-zA-Z0-9_-]+$/),
			name: z.string().min(1).max(255),
			size: z.number().int().positive().max(maximum),
			thumbnail_size: z.number().int().positive().max(MAX_THUMBNAIL_BYTES).optional(),
		}),
	),
	async (c) => {
		const { conversation_id: cid, name, size, thumbnail_size } = c.req.valid("json");
		const { userId } = getAuth(c);
		await member(c.env, cid, userId);
		const file = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-90);
		const key = `chat/${cid}/${userId}/${prefixedId("file")}_${file}`;
		const origin = new URL(c.req.url).origin;
		const thumbnailKey = key + ".thumb.jpg";
		const [url, thumbnailURL] = await Promise.all([
			mediaURL(c.env, origin, key, "PUT", size),
			thumbnail_size && mediaURL(c.env, origin, thumbnailKey, "PUT", thumbnail_size),
		]);
		const thumbnail = thumbnailURL ? { key: thumbnailKey, size: thumbnail_size, url: thumbnailURL } : undefined;
		return c.json({ url, key, size, name, thumbnail });
	},
);

mediaRoutes.post(
	"/download",
	requireUser,
	validateBody(
		z.object({
			key: z
				.string()
				.regex(/^chat\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/)
				.max(512),
		}),
	),
	async (c) => {
		const { key } = c.req.valid("json");
		const [, id] = key.split("/");
		const { userId } = getAuth(c);
		await member(c.env, id, userId);
		if (!(await c.env.MEDIA.head(key))) throw new ApiError(404, "file_missing");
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
		throw new ApiError(403, "forbidden");
	if (data.method === "PUT") {
		if (!c.req.raw.body || Number(c.req.header("content-length")) !== data.size)
			throw new ApiError(400, "invalid_size");
		await c.env.MEDIA.put(data.key, c.req.raw.body);
		return c.json({ ok: true });
	}
	const range = c.req.header("range");
	const headers = new Headers({
		"accept-ranges": "bytes",
		"content-type": "application/octet-stream",
		"content-disposition": "attachment",
		"x-content-type-options": "nosniff",
	});
	if (range) {
		const object = await c.env.MEDIA.head(data.key);
		if (!object) return c.notFound();
		const size = object.size;
		const parts = /^bytes=(\d*)-(\d*)$/i.exec(range);
		const start = parts?.[1] ? Number(parts[1]) : Math.max(0, size - Number(parts?.[2]));
		const end = parts?.[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
		if (!parts || start > end || start >= size) {
			headers.set("content-range", "bytes */" + size);
			return new Response(null, { status: 416, headers });
		}
		const length = end - start + 1;
		const file = await c.env.MEDIA.get(data.key, { range: { offset: start, length } });
		if (!file) return c.notFound();
		headers.set("content-range", `bytes ${start}-${end}/${size}`);
		headers.set("content-length", String(length));
		return new Response(file.body, { status: 206, headers });
	}
	const file = await c.env.MEDIA.get(data.key);
	if (!file) return c.notFound();
	headers.set("content-length", String(file.size));
	return new Response(file.body, { headers });
});

// A new random URL on each change allows clients to cache the thumbnail.
mediaRoutes.get("/avatars/:file", async (c) => {
	const file = c.req.param("file");
	if (!/^[a-zA-Z0-9_-]{32}\.jpg$/.test(file)) return c.notFound();
	const image = await c.env.MEDIA.get("avatars/" + file);
	if (!image) return c.notFound();
	return new Response(image.body, {
		headers: {
			"content-type": "image/jpeg",
			"cache-control": "private, max-age=3600",
			"x-content-type-options": "nosniff",
		},
	});
});
