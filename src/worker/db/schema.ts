import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
	userId: text("user_id").primaryKey(),
	email: text("email").notNull().unique(),
	handle: text("handle").unique(),
	displayName: text("display_name"),
	avatarUrl: text("avatar_url"),
	createdAt: integer("created_at").notNull(),
	lastLoginAt: integer("last_login_at").notNull(),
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
	type: text("type").notNull(), // dm_human | dm_agent | group
	latestSeq: integer("latest_seq").notNull().default(0),
	lastPreview: text("last_preview"),
	lastSenderId: text("last_sender_id"),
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
		principalId: text("principal_id").notNull(),
		principalType: text("principal_type").notNull(), // user | agent
		role: text("role").notNull().default("member"), // owner | admin | member
		joinedAt: integer("joined_at").notNull(),
		lastReadSeq: integer("last_read_seq").notNull().default(0),
		hiddenThroughSeq: integer("hidden_through_seq"),
	},
	(t) => [primaryKey({ columns: [t.conversationId, t.principalId] })],
);

export const agents = sqliteTable("agents", {
	agentId: text("agent_id").primaryKey(),
	ownerUserId: text("owner_user_id")
		.notNull()
		.references(() => users.userId, { onDelete: "cascade" }),
	hostDeviceId: text("host_device_id"),
	slug: text("slug").notNull().unique(),
	name: text("name").notNull(),
	description: text("description"),
	avatarUrl: text("avatar_url"),
	transportType: text("transport_type").notNull(), // a2a | local_harness
	a2aEndpointUrl: text("a2a_endpoint_url"),
	a2aAuthEncrypted: text("a2a_auth_encrypted"),
	agentCardJson: text("agent_card_json").notNull().default("{}"),
	accessMode: text("access_mode").notNull().default("private"),
	defaultQuotaJson: text("default_quota_json").notNull().default("{}"),
	globalQuotaJson: text("global_quota_json").notNull().default("{}"),
	status: text("status").notNull().default("active"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const agentShareLinks = sqliteTable("agent_share_links", {
	linkId: text("link_id").primaryKey(),
	agentId: text("agent_id")
		.notNull()
		.references(() => agents.agentId, { onDelete: "cascade" }),
	slug: text("slug").notNull().unique(),
	tokenHash: text("token_hash").notNull(),
	autoApprove: integer("auto_approve").notNull().default(0),
	allowGroupInvite: integer("allow_group_invite").notNull().default(0),
	quotaTemplateJson: text("quota_template_json").notNull().default("{}"),
	maxClaims: integer("max_claims"),
	currentClaims: integer("current_claims").notNull().default(0),
	expiresAt: integer("expires_at"),
	revokedAt: integer("revoked_at"),
	createdAt: integer("created_at").notNull(),
});

export const agentGrants = sqliteTable("agent_grants", {
	grantId: text("grant_id").primaryKey(),
	agentId: text("agent_id")
		.notNull()
		.references(() => agents.agentId, { onDelete: "cascade" }),
	granteeUserId: text("grantee_user_id")
		.notNull()
		.references(() => users.userId, { onDelete: "cascade" }),
	sourceLinkId: text("source_link_id").references(() => agentShareLinks.linkId, {
		onDelete: "set null",
	}),
	status: text("status").notNull(),
	allowGroupInvite: integer("allow_group_invite").notNull().default(0),
	allowDm: integer("allow_dm").notNull().default(1),
	harnessProfile: text("harness_profile").notNull().default("guest_readonly"),
	quotaLimitJson: text("quota_limit_json").notNull().default("{}"),
	requestNote: text("request_note"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const agentTasks = sqliteTable("agent_tasks", {
	taskId: text("task_id").primaryKey(),
	agentId: text("agent_id")
		.notNull()
		.references(() => agents.agentId, { onDelete: "cascade" }),
	conversationId: text("conversation_id")
		.notNull()
		.references(() => conversations.conversationId, { onDelete: "cascade" }),
	triggerMessageId: text("trigger_message_id").notNull(),
	callerUserId: text("caller_user_id")
		.notNull()
		.references(() => users.userId),
	inputTarget: text("input_target"),
	inputPrompt: text("input_prompt"),
	externalTaskId: text("external_task_id"),
	status: text("status").notNull(),
	title: text("title"),
	progressText: text("progress_text"),
	resultSummary: text("result_summary"),
	artifactsJson: text("artifacts_json").notNull().default("[]"),
	errorMessage: text("error_message"),
	createdAt: integer("created_at").notNull(),
	startedAt: integer("started_at"),
	finishedAt: integer("finished_at"),
});

export const usageLedger = sqliteTable("usage_ledger", {
	ledgerId: text("ledger_id").primaryKey(),
	agentId: text("agent_id")
		.notNull()
		.references(() => agents.agentId, { onDelete: "cascade" }),
	grantId: text("grant_id").references(() => agentGrants.grantId, {
		onDelete: "set null",
	}),
	callerUserId: text("caller_user_id")
		.notNull()
		.references(() => users.userId),
	taskId: text("task_id").references(() => agentTasks.taskId, {
		onDelete: "set null",
	}),
	requestUnits: integer("request_units").notNull().default(1),
	inputTokens: integer("input_tokens").notNull().default(0),
	outputTokens: integer("output_tokens").notNull().default(0),
	durationMs: integer("duration_ms").notNull().default(0),
	status: text("status").notNull(),
	createdAt: integer("created_at").notNull(),
});

export const taskSteps = sqliteTable("task_steps", {
	stepId: integer("step_id").primaryKey({ autoIncrement: true }),
	taskId: text("task_id")
		.notNull()
		.references(() => agentTasks.taskId, { onDelete: "cascade" }),
	status: text("status").notNull(),
	detail: text("detail").notNull(),
	createdAt: integer("created_at").notNull(),
});
