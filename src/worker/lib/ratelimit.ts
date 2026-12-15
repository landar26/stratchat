import { HTTPException } from "hono/http-exception";

const WINDOW_MS = 60_000;
const buckets = new Map<string, { count: number; resetAt: number }>();

export function enforceRateLimit(key: string, maxPerMinute: number): void {
	const now = Date.now();
	const current = buckets.get(key);
	if (!current || current.resetAt <= now) {
		buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
		return;
	}
	if (current.count >= maxPerMinute) {
		throw new HTTPException(429, {
			message: "Too many requests. Please slow down and try again.",
		});
	}
	current.count += 1;
}
