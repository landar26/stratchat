export interface StoredSession {
	accessToken: string;
	refreshToken: string;
	userId: string;
}

const STORAGE_KEY = "stratchat_web_session";

export function loadSession(): StoredSession | null {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		return raw ? (JSON.parse(raw) as StoredSession) : null;
	} catch {
		return null;
	}
}

export function saveSession(session: StoredSession | null): void {
	if (!session) {
		localStorage.removeItem(STORAGE_KEY);
		return;
	}
	localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export async function apiFetch<T = Record<string, unknown>>(
	path: string,
	options: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
	const doReq = async (token?: string) => {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (token) headers.Authorization = `Bearer ${token}`;
		if (options.body !== undefined) headers["Content-Type"] = "application/json";
		return fetch(path, {
			method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
			headers,
			body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
		});
	};

	const session = options.auth === false ? null : loadSession();
	let res = await doReq(session?.accessToken);

	if (res.status === 401 && session?.refreshToken) {
		const ref = await fetch("/api/v1/auth/refresh", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ refresh_token: session.refreshToken }),
		});
		if (ref.ok) {
			const data = (await ref.json()) as {
				access_token: string;
				refresh_token: string;
			};
			saveSession({
				...session,
				accessToken: data.access_token,
				refreshToken: data.refresh_token,
			});
			res = await doReq(data.access_token);
		} else {
			saveSession(null);
		}
	}

	const text = await res.text();
	const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
	if (!res.ok) {
		throw new Error(
			(json.message as string) || (json.error as string) || `HTTP ${res.status}`,
		);
	}
	return json as T;
}
