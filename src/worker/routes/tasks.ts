import { zValidator } from "@hono/zod-validator";
import { desc, eq, or } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { agentTasks, agents } from "../db/schema";
import type { AppEnv } from "../env";
import { getAuth, requireUser } from "../lib/auth";

export const taskRoutes = new Hono<AppEnv>();

taskRoutes.use("*", requireUser);

const resumeSchema = z.object({
	approved: z.boolean().optional(),
	text: z.string().trim().max(4000).optional(),
});

function brief(task: typeof agentTasks.$inferSelect, agent: { name: string; ownerUserId: string }) {
	return {
		task_id: task.taskId,
		agent_id: task.agentId,
		agent_name: agent.name,
		caller_user_id: task.callerUserId,
		owner_user_id: agent.ownerUserId,
		conversation_id: task.conversationId,
		status: task.status,
		title: task.title,
		progress_text: task.progressText,
		input_target: task.inputTarget,
		input_prompt: task.inputPrompt,
		error_message: task.errorMessage,
		created_at: task.createdAt,
		started_at: task.startedAt,
		finished_at: task.finishedAt,
	};
}

taskRoutes.get("/", async (c) => {
	const { userId } = getAuth(c);
	const rows = await c
		.get("db")
		.select({ task: agentTasks, name: agents.name, ownerUserId: agents.ownerUserId })
		.from(agentTasks)
		.innerJoin(agents, eq(agents.agentId, agentTasks.agentId))
		.where(or(eq(agentTasks.callerUserId, userId), eq(agents.ownerUserId, userId)))
		.orderBy(desc(agentTasks.createdAt))
		.limit(100);
	return c.json({ tasks: rows.map((r) => brief(r.task, r)) });
});

taskRoutes.get("/:taskId", async (c) => {
	const auth = getAuth(c);
	const taskId = c.req.param("taskId");
	if (!taskId) throw new HTTPException(400, { message: "taskId required" });
	const db = c.get("db");

	const task = await db.select().from(agentTasks).where(eq(agentTasks.taskId, taskId)).get();
	if (!task) throw new HTTPException(404, { message: "Task not found." });

	const agent = await db
		.select({ ownerUserId: agents.ownerUserId, name: agents.name })
		.from(agents)
		.where(eq(agents.agentId, task.agentId))
		.get();

	if (task.callerUserId !== auth.userId && agent?.ownerUserId !== auth.userId) {
		throw new HTTPException(403, { message: "Forbidden." });
	}

	const steps = await c.env.DB.prepare(
		"SELECT status, detail, created_at FROM task_steps WHERE task_id = ? ORDER BY step_id DESC LIMIT 50",
	)
		.bind(taskId)
		.all();
	return c.json({
		task: {
			...brief(task, agent!),
			result_summary: task.resultSummary,
			artifacts: JSON.parse(task.artifactsJson || "[]"),
			steps: steps.results.reverse(),
		},
	});
});

taskRoutes.post("/:taskId/cancel", async (c) => {
	const auth = getAuth(c);
	const taskId = c.req.param("taskId");
	if (!taskId) throw new HTTPException(400, { message: "taskId required" });
	const db = c.get("db");

	const task = await db.select().from(agentTasks).where(eq(agentTasks.taskId, taskId)).get();
	if (!task) throw new HTTPException(404, { message: "Task not found." });

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(task.agentId));
	try {
		const res = await gw.cancelTask(taskId, auth.userId);
		return c.json({ task_id: taskId, ...res });
	} catch (err) {
		throw new HTTPException(400, {
			message: err instanceof Error ? err.message : "Cancel failed.",
		});
	}
});

taskRoutes.post("/:taskId/resume", zValidator("json", resumeSchema), async (c) => {
	const auth = getAuth(c);
	const taskId = c.req.param("taskId");
	if (!taskId) throw new HTTPException(400, { message: "taskId required" });
	const body = c.req.valid("json");
	const db = c.get("db");

	const task = await db.select().from(agentTasks).where(eq(agentTasks.taskId, taskId)).get();
	if (!task) throw new HTTPException(404, { message: "Task not found." });

	const gw = c.env.AGENT_GATEWAY.get(c.env.AGENT_GATEWAY.idFromName(task.agentId));
	try {
		const res = await gw.resumeTask(taskId, auth.userId, body);
		return c.json({ task_id: taskId, ...res });
	} catch (err) {
		throw new HTTPException(400, {
			message: err instanceof Error ? err.message : "Resume failed.",
		});
	}
});

// Artifact binary upload endpoint for local harness -> R2
taskRoutes.put("/:taskId/artifacts", async (c) => {
	const auth = getAuth(c);
	const taskId = c.req.param("taskId");
	const key = c.req.query("key");
	if (!taskId || !key || !key.startsWith(`artifacts/${taskId}/`)) {
		throw new HTTPException(400, { message: "Invalid artifact key." });
	}

	const db = c.get("db");
	const task = await db.select().from(agentTasks).where(eq(agentTasks.taskId, taskId)).get();
	if (!task) throw new HTTPException(404, { message: "Task not found." });

	const agent = await db
		.select({ ownerUserId: agents.ownerUserId, name: agents.name })
		.from(agents)
		.where(eq(agents.agentId, task.agentId))
		.get();
	if (!agent || agent.ownerUserId !== auth.userId) {
		throw new HTTPException(403, { message: "Only agent owner can upload artifacts." });
	}

	if (c.env.DEV_EXPOSE_OTP !== "1") throw new HTTPException(400, { message: "请使用预签名地址直传" });
	const body = c.req.raw.body;
	const size = Number(c.req.header("content-length"));
	if (!body || !size || size > 50 * 1024 * 1024) {
		throw new HTTPException(413, { message: "Artifact exceeds 50MB limit." });
	}

	await c.env.MEDIA.put(key, body, {
		httpMetadata: {
			contentType: c.req.header("content-type") ?? "application/octet-stream",
		},
	});

	return c.json({ ok: true, key, uri: `r2://${key}`, bytes: size });
});
