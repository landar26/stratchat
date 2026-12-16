import { useEffect, useId, useRef, useState, type ReactNode } from "react";

const paths = {
	trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
	chats:
		"M21 11.5c0 4.6-4 8-9 8-1.3 0-2.6-.2-3.7-.6L3 21l1.3-5C3.5 14.8 3 13.2 3 11.5c0-4.6 4-8 9-8s9 3.4 9 8Z",
	friends:
		"M15 21v-1.5c0-3.2-2.8-5.5-6.5-5.5S2 16.3 2 19.5V21ZM12 7.5A3.5 3.5 0 1 1 5 7.5a3.5 3.5 0 0 1 7 0Zm4-3a3.5 3.5 0 0 1 0 6.7m1.5 3c2.8.6 4.5 2.7 4.5 5.3V21h-4",
	agents:
		"M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2ZM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
	tasks: "M3 6l1.8 1.8L8 4m3 2h10M3 13l1.8 1.8L8 11m3 2h10M4 20h2m5 0h10",
	settings:
		"M10 2h4l.7 2.6 2.4 1.3 2.6-.6 2 3.4-1.9 2v2.6l1.9 2-2 3.4-2.6-.6-2.4 1.3L14 22h-4l-.7-2.6-2.4-1.3-2.6.6-2-3.4 1.9-2v-2.6l-1.9-2 2-3.4 2.6.6 2.4-1.3ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z",
	search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
	add: "M12 5v14M5 12h14",
	compose: "M13 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-7M10 14l.6-3L19 2.6 21.4 5 13 13.4Z",
	close: "M6 6l12 12M6 18 18 6",
	send: "M12 19V5m-6 6 6-6 6 6",
	back: "m15 5-7 7 7 7",
	next: "m9 5 7 7-7 7",
	check: "m5 12 4 4 10-10",
	alert: "M12 6v7m0 4v.3",
	more: "M5 12h.1M12 12h.1M19 12h.1",
	refresh: "M20 11a8 8 0 1 0-1 5M20 5v6h-6",
	file: "m9 13 6-6a2.2 2.2 0 0 1 3.1 3.1L10 18.2A4 4 0 0 1 4.3 12.5L13 3.8a5.6 5.6 0 0 1 8 8L12 21",
	reply: "M10 5 3 11l7 6v-4c5 0 8 1 11 6-1-8-4-10-11-10Z",
	link: "M10 14l4-4m-6 1-2 2a4 4 0 1 0 5 6l3-3m2-3 2-2a4 4 0 1 0-5-6l-3 3",
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 19 }: { name: IconName; size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			aria-hidden="true"
			fill="none"
			stroke="currentColor"
			strokeWidth={name === "more" ? 3.4 : 1.8}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d={paths[name]} />
		</svg>
	);
}

export function Avatar({ name, kind, size = 42 }: { name: string; kind?: string; size?: number }) {
	const agent = kind === "agent" || kind === "dm_agent";
	return (
		<span
			aria-hidden="true"
			className={"avatar " + (agent ? "agent" : kind === "group" ? "group" : "")}
			style={{ width: size, height: size, fontSize: size * 0.42 }}
		>
			{agent ? (
				<svg viewBox="0 0 44 44" width={size} height={size} fill="currentColor">
					<circle cx="22" cy="8" r="2.6" />
					<rect x="20.6" y="8" width="2.8" height="7" />
					<rect x="5" y="19" width="34" height="8" rx="3" />
					<rect x="8" y="13" width="28" height="20" rx="6" />
					<rect x="12" y="18" width="20" height="10" rx="5" fill="white" />
					<circle cx="17.5" cy="23" r="2" />
					<circle cx="26.5" cy="23" r="2" />
					<rect x="12.5" y="35" width="19" height="3" rx="1.5" />
				</svg>
			) : kind === "group" ? (
				<Icon name="friends" size={size * 0.59} />
			) : (
				Array.from(name.replace(/^@/, ""))[0]?.toUpperCase()
			)}
		</span>
	);
}

export function Badge({ count }: { count: number }) {
	return count > 0 ? <span className="count">{count > 99 ? "99+" : count}</span> : null;
}

export function chatTime(timestamp: number) {
	const date = new Date(timestamp);
	const today = new Date();
	if (date.toDateString() === today.toDateString())
		return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
	today.setDate(today.getDate() - 1);
	return date.toDateString() === today.toDateString()
		? "昨天"
		: date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function TaskIcon({ status }: { status: string }) {
	const busy = ["working", "submitted", "queued"].includes(status);
	return (
		<span className={"taskIcon " + (busy ? "busy" : status)} aria-hidden="true">
			{!busy && <Icon name={status === "completed" ? "check" : "alert"} size={16} />}
		</span>
	);
}

export function Sheet({
	title,
	children,
	close,
	footer,
	wide = false,
	busy = false,
}: {
	title: string;
	children: ReactNode;
	close: () => void;
	footer?: ReactNode;
	wide?: boolean;
	busy?: boolean;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const id = useId();
	useEffect(() => {
		const dialog = ref.current!;
		dialog.showModal();
		return () => dialog.close();
	}, []);
	return (
		<dialog
			ref={ref}
			aria-labelledby={id}
			className={wide ? "wide" : ""}
			onCancel={(e) => {
				e.preventDefault();
				if (!busy) close();
			}}
		>
			<header>
				<h2 id={id}>{title}</h2>
				<button className="icon" type="button" aria-label="关闭" disabled={busy} onClick={close}>
					<Icon name="close" />
				</button>
			</header>
			<div className="sheetBody">{children}</div>
			<footer>
				{footer ?? (
					<button className="primary" onClick={close}>
						完成
					</button>
				)}
			</footer>
		</dialog>
	);
}

export function Menu({
	label,
	icon,
	children,
	placement = "",
}: {
	label: string;
	icon: IconName;
	children: ReactNode;
	placement?: string;
}) {
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		function dismiss(event: Event) {
			if (!root.current?.contains(event.target as Node)) setOpen(false);
		}
		document.addEventListener("pointerdown", dismiss);
		document.addEventListener("focusin", dismiss);
		return () => {
			document.removeEventListener("pointerdown", dismiss);
			document.removeEventListener("focusin", dismiss);
		};
	}, [open]);
	return (
		<div
			className={"menu " + placement}
			ref={root}
			onKeyDown={(event) => {
				if (event.key === "Escape" && open) {
					setOpen(false);
					root.current?.querySelector("button")?.focus();
				}
			}}
		>
			<button
				className="icon"
				aria-label={label}
				title={label}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<Icon name={icon} size={21} />
			</button>
			{open && (
				<div className="menuList" onClick={() => setOpen(false)}>
					{children}
				</div>
			)}
		</div>
	);
}

// The desktop split view can be resized without taking space from the phone layout.
export function Inbox({ children }: { children: ReactNode }) {
	const ref = useRef<HTMLElement>(null);
	const [width, setWidth] = useState<number>();
	const [actual, setActual] = useState(300);
	useEffect(() => {
		const observer = new ResizeObserver(() => setActual(ref.current!.offsetWidth));
		observer.observe(ref.current!);
		return () => observer.disconnect();
	}, []);
	const resize = (value: number) => setWidth(Math.min(400, Math.max(245, value)));
	return (
		<aside className="inbox" ref={ref} style={width ? { width } : undefined}>
			{children}
			<div
				className="divider"
				role="separator"
				aria-label="会话列表宽度"
				aria-orientation="vertical"
				aria-valuemin={245}
				aria-valuemax={400}
				aria-valuenow={actual}
				tabIndex={0}
				onDoubleClick={() => setWidth(undefined)}
				onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
				onPointerMove={(e) => {
					if (e.currentTarget.hasPointerCapture(e.pointerId))
						resize(e.clientX - ref.current!.getBoundingClientRect().left);
				}}
				onKeyDown={(e) => {
					if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
						e.preventDefault();
						resize(actual + (e.key === "ArrowLeft" ? -12 : 12));
					}
					if (e.key === "Enter") setWidth(undefined);
				}}
			/>
		</aside>
	);
}
