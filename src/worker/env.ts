import type { DrizzleD1Database } from "drizzle-orm/d1";
import type * as schema from "./db/schema";
import type { AgentGatewayDO } from "./do/AgentGatewayDO";
import type { ConversationDO } from "./do/ConversationDO";
import type { UserInboxDO } from "./do/UserInboxDO";

export interface Env {
	DB: D1Database;
	MEDIA: R2Bucket;
	R2_ACCOUNT_ID?: string;
	R2_ACCESS_KEY_ID?: string;
	R2_SECRET_ACCESS_KEY?: string;
	R2_BUCKET?: string;
	ASSETS: Fetcher;
	CONVERSATIONS: DurableObjectNamespace<ConversationDO>;
	USER_INBOX: DurableObjectNamespace<UserInboxDO>;
	AGENT_GATEWAY: DurableObjectNamespace<AgentGatewayDO>;
	SESSION_SECRET: string;
	RESEND_API_KEY?: string;
	EMAIL_FROM?: string;
	REVIEW_EMAIL?: string;
	REVIEW_OTP?: string;
	DEV_EXPOSE_OTP?: string;
	APNS_KEY_PEM?: string;
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	APNS_BUNDLE_ID?: string;
	APNS_MAC_BUNDLE_ID?: string;
	APPLE_TEAM_ID?: string;
}

export interface AuthContext {
	userId: string;
	sessionId: string;
	deviceId: string;
}

export interface AppEnv {
	Bindings: Env;
	Variables: {
		db: DrizzleD1Database<typeof schema>;
		auth?: AuthContext;
	};
}
