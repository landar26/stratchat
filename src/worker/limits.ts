export const EMAIL_OTP_TTL_MS = 10 * 60 * 1000; // 10 min
export const EMAIL_OTP_COOLDOWN_MS = 60 * 1000; // 60 sec
export const EMAIL_OTP_MAX_ATTEMPTS = 5;

export const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days

export const RATE_MAX_EMAIL_SEND_IP = 20;
export const RATE_MAX_EMAIL_SEND_ADDR = 5;
export const RATE_MAX_EMAIL_VERIFY = 20;

export const MAX_MESSAGE_LENGTH = 16_000;
export const MAX_SYNC_BATCH = 200;
export const MAX_GROUP_MEMBERS = 200;
export const MAX_THUMBNAIL_BYTES = 96 * 1024;
