import { clearMediaCache } from "./mediaCache";
import { clearHistoryCache } from "./chatSync";
import { measuredFetch } from "./network";
import { failure } from "./i18n";

export interface StoredSession {
	sessionId?: string;
	accessToken: string;
	refreshToken: string;
	userId: string;
}

const STORAGE_KEY = "stratchat_im_session";

export function loadSession(): StoredSession | null {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		return raw ? (JSON.parse(raw) as StoredSession) : null;
	} catch {
		return null;
	}
}

export function saveSession(session: StoredSession | null): Promise<void> {
	let cleanup = Promise.resolve();
	const previous = loadSession();
	if (!session || previous?.sessionId !== session.sessionId || previous?.userId !== session.userId) {
		clearHistoryCache();
		if (previous) cleanup = clearMediaCache(previous);
	}
	if (!session) {
		localStorage.removeItem(STORAGE_KEY);
	} else {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
	}
	return cleanup;
}

// Another tab may sign out or switch accounts while a media transfer is pending.
window.addEventListener("storage", event => {
	if (event.key !== STORAGE_KEY || !event.oldValue) return;
	let previous: StoredSession;
	try { previous = JSON.parse(event.oldValue); } catch { return; }
	const next = loadSession();
	if (previous && (previous.sessionId !== next?.sessionId || previous.userId !== next?.userId)) {
		clearHistoryCache();
		void clearMediaCache(previous);
	}
});

let refreshing: Promise<StoredSession | null> | undefined;
async function renew(session: StoredSession): Promise<StoredSession | null> {
	const current = loadSession();
	if (!current || current.userId !== session.userId) return null;
	if (current.refreshToken !== session.refreshToken) return current;
	if (!refreshing) {
		refreshing = (async () => {
			const ref = await measuredFetch("/api/v1/auth/refresh", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ refresh_token: session.refreshToken }),
			});
			if (loadSession()?.refreshToken !== session.refreshToken) return null;
			if (!ref.ok) {
				if (ref.status === 401) await saveSession(null);
				return null;
			}
			const data = (await ref.json()) as { access_token: string; refresh_token: string };
			const next = { ...session, accessToken: data.access_token, refreshToken: data.refresh_token };
			saveSession(next);
			return next;
		})().finally(() => {
			refreshing = undefined;
		});
	}
	const result = await refreshing;
	return result?.userId === session.userId ? result : null;
}

export class RateLimitError extends Error {
	readonly seconds: number;
	constructor(message: string, seconds: number) {
		super(message);
		this.seconds = seconds;
	}
}

export async function apiFetch<T = Record<string, unknown>>(
	path: string,
	options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
	const doReq = async (token?: string) => {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (token) headers.Authorization = `Bearer ${token}`;
		if (options.body !== undefined) headers["Content-Type"] = "application/json";
		return measuredFetch(path, {
			method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
			headers,
			body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
		});
	};

	const session = options.auth === false ? null : loadSession();
	let res = await doReq(session?.accessToken);

	if (res.status === 401 && session?.refreshToken) {
		const updated = await renew(session);
		if (updated) res = await doReq(updated.accessToken);
	}

	const text = await res.text();
	let json: Record<string, unknown>;
	try {
		json = text ? JSON.parse(text) : {};
	} catch {
		throw new Error(failure("internal_error"));
	}
	if (!res.ok) {
		const message = failure(json.code ?? json.error);
		if (res.status === 429 && typeof json.retry_after === "number" && json.retry_after > 0) {
			throw new RateLimitError(message, json.retry_after);
		}
		throw new Error(message);
	}
	return json as T;
}
