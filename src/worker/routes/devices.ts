import { validateBody } from "../lib/errors";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { sessions } from "../db/schema";
import type { AppEnv } from "../env";
import { getAuth, requireUser } from "../lib/auth";

export const deviceRoutes = new Hono<AppEnv>();

const apnsSchema = z.object({
	language: z.enum(["zh-Hans", "zh-Hant", "en"]).default("en"),
	apns_token: z.string().trim().min(16).max(256),
	apns_env: z.enum(["production", "sandbox"]).default("production"),
	device_name: z.string().trim().max(80).optional(),
});

deviceRoutes.put("/apns", requireUser, validateBody(apnsSchema), async (c) => {
	const auth = getAuth(c);
	const body = c.req.valid("json");
	const db = c.get("db");

	await db
		.update(sessions)
		.set({
			apnsToken: body.apns_token,
			apnsEnv: body.apns_env,
			language: body.language,
			...(body.device_name ? { deviceName: body.device_name } : {}),
			lastSeen: Date.now(),
		})
		.where(eq(sessions.sessionId, auth.sessionId));

	return c.json({ ok: true });
});
