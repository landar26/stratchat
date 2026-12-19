import { useEffect, useRef } from "react";
import { apiFetch, loadSession, saveSession } from "./api";
import { retryDelay } from "./chatSync";
import { recordNetwork } from "./network";

export function useInbox(userId: string | undefined, handlers: {
	sync: () => void;
	event: (event: string, payload: unknown) => void;
}) {
	const latest = useRef(handlers);
	latest.current = handlers;
	useEffect(() => {
		if (!userId) return;
		let stopped = false;
		// HTTP remains usable when a network blocks the WebSocket upgrade.
		const fallback = window.setTimeout(() => latest.current.sync(), 2000);
		let connecting = false;
		let socket: WebSocket | undefined;
		let retries = 0;
		let checkToken = false;
		let timer: number | undefined;
		let heartbeat: number | undefined;
		let deadline: number | undefined;
		const retry = () => {
			if (stopped || !navigator.onLine) return;
			clearTimeout(timer);
			timer = window.setTimeout(connect, retryDelay(retries++));
		};
		const connect = async () => {
			if (stopped || socket || connecting || !navigator.onLine) return;
			connecting = true;
			clearTimeout(timer);
			try {
				// A failed handshake may need token renewal. Healthy reconnects need no preflight.
				if (checkToken) await apiFetch("/api/v1/auth/me");
				const session = loadSession();
				if (stopped || !session || session.userId !== userId) return;
				const url = new URL("/api/v1/inbox/ws", location.href);
				url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
				url.searchParams.set("token", session.accessToken);
				const start = performance.now();
				const ws = socket = new WebSocket(url);
				let opened = false;
				const disconnected = () => {
					if (stopped || socket !== ws) return;
					socket = undefined;
					clearInterval(heartbeat);
					clearTimeout(deadline);
					checkToken = !opened;
					if (!opened) recordNetwork("inbox", start, false);
					ws.close();
					retry();
				};
				deadline = window.setTimeout(disconnected, 15000);
				ws.onclose = disconnected;
				ws.onopen = () => {
					if (socket !== ws || stopped) return;
					clearTimeout(fallback);
					opened = true;
					checkToken = false;
					recordNetwork("inbox", start, true);
					clearTimeout(deadline);
					retries = 0;
					heartbeat = window.setInterval(() => {
						if (ws.readyState !== WebSocket.OPEN) return disconnected();
						ws.send("ping");
						deadline = window.setTimeout(disconnected, 12000);
					}, 25000);
					latest.current.sync();
				};
				ws.onmessage = ({ data }) => {
					if (stopped || socket !== ws) return;
					if (data === "pong") return clearTimeout(deadline);
					const { event, payload } = JSON.parse(data);
					if (event === "inbox.connected") return;
					if (event === "session.revoked") {
						if (loadSession()?.sessionId === session.sessionId) {
							void saveSession(null).finally(() => location.reload());
						}
						return;
					}
					latest.current.event(event, payload);
				};
			} catch {
				if (stopped) return;
				if (!loadSession()) location.reload();
				else retry();
			} finally {
				connecting = false;
			}
		};
		const resume = () => {
			if (document.hidden) return;
			if (socket?.readyState === WebSocket.OPEN) latest.current.sync();
			else void connect();
		};
		const offline = () => socket?.close();
		void connect();
		window.addEventListener("online", resume);
		window.addEventListener("offline", offline);
		document.addEventListener("visibilitychange", resume);
		return () => {
			stopped = true;
			clearTimeout(fallback);
			clearTimeout(timer);
			clearInterval(heartbeat);
			clearTimeout(deadline);
			socket?.close();
			window.removeEventListener("online", resume);
			window.removeEventListener("offline", offline);
			document.removeEventListener("visibilitychange", resume);
		};
	}, [userId]);
}
