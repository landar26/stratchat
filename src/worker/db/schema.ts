import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
	userId: text("user_id").primaryKey(),
	email: text("email").notNull().unique(),
	displayName: text("display_name"),
	avatarUrl: text("avatar_url"),
	createdAt: integer("created_at").notNull(),
	lastLoginAt: integer("last_login_at").notNull(),
});

export const inboxPresence = sqliteTable("inbox_presence", {
	userId: text("user_id").primaryKey().references(() => users.userId, { onDelete: "cascade" }),
});

export const sessions = sqliteTable("sessions", {
	sessionId: text("session_id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.userId, { onDelete: "cascade" }),
	deviceId: text("device_id").notNull(),
	platform: text("platform").notNull().default("unknown"),
	deviceName: text("device_name"),
	refreshTokenHash: text("refresh_token_hash").notNull(),
	apnsToken: text("apns_token"),
	apnsEnv: text("apns_env"),
	language: text("language").notNull().default("en"),
	expiresAt: integer("expires_at").notNull(),
	revokedAt: integer("revoked_at"),
	createdAt: integer("created_at").notNull(),
	lastSeen: integer("last_seen").notNull(),
});

export const emailOtps = sqliteTable("email_otps", {
	otpId: text("otp_id").primaryKey(),
	email: text("email").notNull(),
	codeHash: text("code_hash").notNull(),
	attempts: integer("attempts").notNull().default(0),
	expiresAt: integer("expires_at").notNull(),
	createdAt: integer("created_at").notNull(),
});

export const friendships = sqliteTable("friendships", {
	friendshipId: text("friendship_id").primaryKey(),
	requesterId: text("requester_id")
		.notNull()
		.references(() => users.userId, { onDelete: "cascade" }),
	addresseeId: text("addressee_id")
		.notNull()
		.references(() => users.userId, { onDelete: "cascade" }),
	pairKey: text("pair_key").notNull().unique(),
	status: text("status").notNull(), // pending | accepted | rejected | blocked
	note: text("note"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const conversations = sqliteTable("conversations", {
	conversationId: text("conversation_id").primaryKey(),
	type: text("type").notNull(), // dm_human | group
	latestSeq: integer("latest_seq").notNull().default(0),
	lastPreview: text("last_preview"),
	lastSenderId: text("last_sender_id").references(() => users.userId),
	dmKey: text("dm_key").unique(),
	title: text("title"),
	avatarUrl: text("avatar_url"),
	createdBy: text("created_by")
		.notNull()
		.references(() => users.userId),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const conversationMembers = sqliteTable(
	"conversation_members",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.conversationId, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.userId, { onDelete: "cascade" }),
		role: text("role").notNull().default("member"), // owner | admin | member
		joinedAt: integer("joined_at").notNull(),
		lastReadSeq: integer("last_read_seq").notNull().default(0),
		hiddenThroughSeq: integer("hidden_through_seq"),
	},
	(t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
);
