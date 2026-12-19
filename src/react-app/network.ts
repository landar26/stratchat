// Per-tab aggregates only. Never store addresses, tokens or message contents.
const metrics = {
	http: { attempts: 0, successes: 0, totalMs: 0 },
	inbox: { attempts: 0, successes: 0, totalMs: 0 },
};

export function recordNetwork(kind: keyof typeof metrics, start: number, ok: boolean) {
	const counter = metrics[kind];
	counter.attempts++;
	if (ok) counter.successes++;
	counter.totalMs += Math.round(performance.now() - start);
}

export function networkStats() {
	return Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, {
		...value, averageMs: value.totalMs / (value.attempts || 1),
		successRate: value.attempts ? value.successes / value.attempts : null,
	}]));
}

Object.defineProperty(window, "stratChatNetworkStats", { value: networkStats, configurable: true });

export async function measuredFetch(path: string, init: RequestInit) {
	const start = performance.now();
	let ok = false;
	try {
		const response = await fetch(path, { ...init, signal: AbortSignal.timeout(20000) });
		ok = response.ok;
		return response;
	} finally {
		recordNetwork("http", start, ok);
	}
}
