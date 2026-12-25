import { apiFetch, loadSession } from "./api";
import { mediaCache } from "./mediaCache";
import { videoParts } from "./videoParts";

export type VideoStream = { url: string; complete: () => Promise<Blob>; close: () => void };

async function controlled() {
	if (!navigator.serviceWorker) return false;
	try {
		const worker = navigator.serviceWorker;
		await worker.register("/video-stream.js");
		if (!worker.controller) {
			await new Promise<void>((resolve) => {
				function finish() {
					clearTimeout(timer);
					worker.removeEventListener("controllerchange", finish);
					resolve();
				}
				const timer = setTimeout(finish, 2500);
				worker.addEventListener("controllerchange", finish);
			});
		}
		return worker.controller?.scriptURL === new URL("/video-stream.js", location.origin).href;
	} catch {
		return false;
	}
}

export async function openVideo(key: string, size: number, type: string): Promise<VideoStream> {
	const session = loadSession();
	if (!session || !Number.isSafeInteger(size) || size <= 0 || size > 50 * 1024 * 1024)
		throw new Error("Invalid video");
	const cache = mediaCache(session);
	const whole = await cache.cached(key, size);
	if (whole) {
		const url = URL.createObjectURL(whole.slice(0, size, type));
		return { url, complete: async () => whole, close: () => URL.revokeObjectURL(url) };
	}
	const sign = async () => {
		const current = loadSession();
		if (current?.userId !== session.userId || current.sessionId !== session.sessionId)
			throw new DOMException("Session ended", "AbortError");
		return (await apiFetch<{ url: string }>("/api/v1/media/download", { body: { key } })).url;
	};
	const { read, complete } = videoParts(cache, key, size, sign);
	// Without service workers let the native player issue ranges directly to R2.
	if (!(await controlled())) return { url: await sign(), complete, close() {} };

	const url = "/__stratchat_video/" + crypto.randomUUID();
	let closed = false;
	function connect(event: MessageEvent) {
		if (event.data?.videoPath !== url || !event.ports[0]) return;
		const port = event.ports[0];
		port.onmessage = async ({ data }) => {
			if (!data) return port.close();
			const { offset, end } = data;
			try {
				if (closed) throw new Error("Closed");
				const part = await read(offset);
				const bytes = await part.slice(0, end - offset).arrayBuffer();
				const last = offset + bytes.byteLength === end;
				port.postMessage(bytes, [bytes]);
				if (last) port.close();
			} catch {
				port.postMessage(null);
				port.close();
			}
		};
		port.postMessage({ size, type });
	}
	navigator.serviceWorker.addEventListener("message", connect);
	return {
		url,
		complete,
		close() {
			closed = true;
			navigator.serviceWorker.removeEventListener("message", connect);
		},
	};
}
