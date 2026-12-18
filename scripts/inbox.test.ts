import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { notifyOnlineMembers } from "../src/worker/lib/inbox.ts";
import type { Env } from "../src/worker/env.ts";

test("group fanout calls only online member inboxes", async () => {
	const db = new DatabaseSync(":memory:");
	try {
		for (const migration of ["0001_init", "0002_device_language", "0003_inbox_presence"]) {
			db.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
		}
		db.exec(`
			INSERT INTO users (user_id, email, created_at, last_login_at) VALUES ('a','a',0,0), ('b','b',0,0), ('c','c',0,0);
			INSERT INTO conversations (conversation_id, type, created_by, created_at, updated_at)
				VALUES ('group', 'group', 'a', 0, 0);
			INSERT INTO conversation_members (conversation_id, user_id, joined_at)
				VALUES ('group','a',0), ('group','b',0);
			INSERT INTO inbox_presence VALUES ('a'), ('c');
		`);
		const calls: string[] = [];
		const env = {
			DB: {
				prepare: (sql: string) => ({
					bind: (id: string) => ({ all: () => ({ results: db.prepare(sql).all(id) }) }),
				}),
			},
			USER_INBOX: {
				idFromName: (id: string) => id,
				get: (id: string) => ({ pushEvent: async () => calls.push(id) }),
			},
		} as unknown as Env;
		await notifyOnlineMembers(env, "group", "message.created", {});
		assert.deepEqual(calls, ["a"]);
		calls.length = 0;
		await notifyOnlineMembers(env, "group", "conversation.created", {}, "a");
		assert.deepEqual(calls, []);
		db.exec("DELETE FROM inbox_presence WHERE user_id = 'a'");
		await notifyOnlineMembers(env, "group", "message.created", {});
		assert.deepEqual(calls, []);
	} finally {
		db.close();
	}
});
