import type { Env } from "../env";

// Presence is only a routing hint. Membership still controls access to every event.
export async function notifyOnlineMembers(
	env: Env,
	conversationId: string,
	event: string,
	payload: unknown,
	excludeUserId?: string,
): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT m.user_id FROM conversation_members m
		 JOIN inbox_presence p ON p.user_id = m.user_id
		 WHERE m.conversation_id = ?`,
	)
		.bind(conversationId)
		.all<{ user_id: string }>();
	await Promise.allSettled(
		results.map(async ({ user_id }) => {
			if (user_id === excludeUserId) return;
			const inbox = env.USER_INBOX.get(env.USER_INBOX.idFromName(user_id));
			await inbox.pushEvent(event, payload);
		}),
	);
}
