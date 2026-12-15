import { timingSafeEqual, webhookSignature } from "../lib/crypto";
import { Hono } from "hono";
import type { A2ATaskArtifactUpdateEvent, A2ATaskStatusUpdateEvent } from "../../shared/a2a";
import type { AppEnv } from "../env";

export const a2aWebhookRoutes = new Hono<AppEnv>();

a2aWebhookRoutes.post("/:agentId/:taskId", async (c) => {
	const agentId = c.req.param("agentId");
	const taskId = c.req.param("taskId");
	const sig = await webhookSignature(c.env.SESSION_SECRET, agentId, taskId);
	const encoder = new TextEncoder();
	if (!timingSafeEqual(encoder.encode(sig), encoder.encode(c.req.query("sig") ?? ""))) {
		return c.json({ error: "invalid_signature" }, 403);
	}
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) {
		return c.json({ error: "invalid_json" }, 400);
	}

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(agentId));
	if (body.kind === "status-update" && !body.status) return c.json({ error: "invalid_status" }, 400);
	if (body.kind === "status-update") {
		await gw.handleA2AStatusUpdate({
			...(body as unknown as A2ATaskStatusUpdateEvent),
			taskId,
		});
	} else if (body.kind === "artifact-update") {
		await gw.handleA2AArtifactUpdate({
			...(body as unknown as A2ATaskArtifactUpdateEvent),
			taskId,
		});
	} else if (body.status && typeof body.status === "object") {
		if (Array.isArray(body.artifacts))
			for (const artifact of body.artifacts) {
				await gw.handleA2AArtifactUpdate({ kind: "artifact-update", taskId, artifact });
			}
		await gw.handleA2AStatusUpdate({
			kind: "status-update",
			taskId,
			status: body.status as A2ATaskStatusUpdateEvent["status"],
		});
	} else return c.json({ error: "invalid_event" }, 400);
	return c.json({ ok: true });
});
