import { useEffect, useState } from "react";

const storageKey = "stratchat.otpDeadlines";
function restore(): Map<string, number> {
	try {
		const saved: [string, number][] = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
		return new Map(saved.filter(([, end]) => Number.isFinite(end) && end > Date.now()));
	} catch {
		return new Map();
	}
}

export function useOtpCooldown(email: string) {
	const key = email.trim().toLowerCase();
	const [deadlines, setDeadlines] = useState(restore);
	const [, setNow] = useState(Date.now);
	const end = deadlines.get(key) ?? 0;
	const remaining = Math.max(0, Math.ceil((end - Date.now()) / 1000));

	useEffect(() => {
		if (!end) return;
		const tick = () => setNow(Date.now());
		tick();
		if (end <= Date.now()) return;
		const timer = window.setInterval(() => {
			tick();
			if (Date.now() >= end) window.clearInterval(timer);
		}, 1000);
		document.addEventListener("visibilitychange", tick);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [end]);

	function startCooldown(seconds: number) {
		const time = Date.now();
		const next = new Map([...deadlines].filter(([, expiry]) => expiry > time));
		next.set(key, time + seconds * 1000);
		setDeadlines(next);
		try {
			sessionStorage.setItem(storageKey, JSON.stringify([...next]));
		} catch {
			// In-memory deadlines still apply when browser storage is disabled.
		}
	}
	return { remaining, cooling: () => (deadlines.get(key) ?? 0) > Date.now(), startCooldown };
}
