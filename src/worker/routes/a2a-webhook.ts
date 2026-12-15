import { Hono } from "hono";
import type {
	A2ATaskArtifactUpdateEvent,
	A2ATaskStatusUpdateEvent,
} from "../../shared/a2a";
import type { AppEnv } from "../env";

export const a2aWebhookRoutes = new Hono<AppEnv>();

a2aWebhookRoutes.post("/:agentId/:taskId", async (c) => {
	const agentId = c.req.param("agentId");
	const taskId = c.req.param("taskId");
	const body = (await c.req.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	if (!body) {
		return c.json({ error: "invalid_json" }, 400);
	}

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(agentId));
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
	}
	return c.json({ ok: true });
});
