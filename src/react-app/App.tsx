import { Avatar, Badge, Icon, Inbox, Menu, Sheet, TaskIcon, chatTime } from "./WorkspaceUI";
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, loadSession, saveSession } from "./api";
import Markdown from "react-markdown";
import "./workspace.css";

// Keep untrusted reports as text and links. Remote images can track readers.
function Report({ text }: { text?: string }) {
	if (!text) return null;
	return (
		<div className="report">
			<Markdown
				skipHtml
				components={{
					img: ({ alt }) => <span>{alt || "图片"}</span>,
					a: ({ href, children }) =>
						href && /^https?:\/\//i.test(href) ? (
							<a href={href} target="_blank" rel="noreferrer noopener">
								{children}
							</a>
						) : (
							<span>{children}</span>
						),
				}}
			>
				{text}
			</Markdown>
		</div>
	);
}

interface User {
	user_id: string;
	email?: string;
	handle: string | null;
	display_name: string | null;
}

interface Conversation {
	is_hidden?: boolean;
	updated_at: number;
	latest_seq: number;
	last_read_seq: number;
	last_sender_id?: string;
	last_preview: string | null;
	unread_count: number;
	conversation_id: string;
	type: string;
	title: string | null;
	members: Array<{
		principal_id: string;
		principal_type: string;
		handle: string | null;
		display_name: string | null;
	}>;
}

interface Message {
	conversation_id: string;
	created_at: number;
	seq: number;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	sender_type: string;
	type: string;
	content: string;
	metadata_json?: string;
}

interface FriendItem {
	friendship_id: string;
	status: string;
	note?: string | null;
	user: User;
}

interface Quota {
	daily_requests?: number;
	monthly_requests?: number | null;
	total_requests?: number | null;
	total_tokens?: number | null;
	requests_per_minute?: number | null;
	max_concurrent?: number;
}
interface AgentItem {
	status: string;
	default_quota?: Quota;
	global_quota?: Quota;
	agent_id: string;
	slug: string;
	name: string;
	description?: string | null;
	transport_type: string;
	access_mode: string;
	online: boolean;
}

interface GrantItem {
	allow_group_invite?: boolean;
	grant_id: string;
	agent_id: string;
	agent_name: string;
	agent_slug: string;
	grantee_user_id?: string;
	grantee_handle?: string | null;
	grantee_display_name?: string | null;
	status: string;
	request_note?: string | null;
	quota_limit?: { daily_requests?: number };
}

interface PublicAgentPreview {
	agent_id: string;
	slug: string;
	name: string;
	description?: string | null;
	transport_type: string;
	online: boolean;
	owner?: { handle?: string | null; display_name?: string | null } | null;
	share_link?: { token_valid: boolean; active: boolean; auto_approve: boolean } | null;
}

function parseWebAgentLink(): { slug: string; token: string } | null {
	const match = window.location.pathname.match(/^\/web\/a\/([^/]+)/);
	if (!match) return null;
	const token = new URLSearchParams(window.location.search).get("t") ?? "";
	return { slug: decodeURIComponent(match[1]), token };
}

type TaskInfo = {
	created_at: number;
	task_id: string;
	agent_name: string;
	title: string;
	status: string;
	conversation_id: string;
	progress_text?: string;
	result_summary?: string;
	error_message?: string;
	input_target?: string;
	caller_user_id: string;
	owner_user_id: string;
	input_prompt?: string;
	steps?: Array<{ status: string; detail: string }>;
	artifacts?: Array<{
		name?: string;
		parts?: Array<{ text?: string; file?: { uri?: string; name?: string } }>;
	}>;
};
const taskLabels: Record<string, string> = {
	submitted: "已提交",
	working: "正在执行任务",
	queued: "排队中",
	completed: "任务已完成",
	"input-required": "等待处理",
	canceled: "已取消",
	expired: "已超时",
	failed: "任务失败",
};
function metaOf(message: Message): Record<string, unknown> {
	try {
		return JSON.parse(message.metadata_json || "{}") ?? {};
	} catch {
		return {};
	}
}
const friendInvite = /^\/web\/u\/([a-z0-9_.-]+)$/.exec(location.pathname)?.[1];
const chatTitle = (c: Conversation, id: string) => {
	const peer = c.members.find((m) => m.principal_id !== id);
	return c.title || peer?.display_name || peer?.handle || "会话";
};
const grantLabels: Record<string, string> = {
	active: "已授权",
	revoked: "已撤销",
	rejected: "已拒绝",
	expired: "已过期",
	paused: "已暂停",
};
function TaskList({ tasks, open }: { tasks: TaskInfo[]; open: (id: string) => void }) {
	const [filter, setFilter] = useState("全部");
	const rows = tasks.filter(
		(t) =>
			filter === "全部" ||
			(filter === "待处理"
				? t.status === "input-required"
				: ["working", "queued", "submitted", "input-required"].includes(t.status)),
	);
	return (
		<>
			<div className="segments">
				{["全部", "进行中", "待处理"].map((item) => (
					<button key={item} aria-pressed={filter === item} onClick={() => setFilter(item)}>
						{item}
					</button>
				))}
			</div>
			<div className="list">
				{!rows.length && <p className="empty">暂无任务</p>}
				{rows.map((t) => (
					<button className="row" key={t.task_id} onClick={() => open(t.task_id)}>
						<TaskIcon status={t.status} />
						<span className="identity">
							<strong>{t.title || t.agent_name}</strong>
							<small>
								{t.agent_name} · {taskLabels[t.status] || t.status}
							</small>
						</span>
						{t.created_at && <time>{chatTime(t.created_at)}</time>}
						<Icon name="next" size={15} />
					</button>
				))}
			</div>
		</>
	);
}
function Permissions({
	agent,
	close,
	submit,
}: {
	agent: AgentItem;
	close: () => void;
	submit: (changes: object) => Promise<void>;
}) {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const sets = [
		{ key: "default_quota", title: "每人默认额度", quota: agent.default_quota, global: false },
		{ key: "global_quota", title: "全部用户总额度", quota: agent.global_quota, global: true },
	];
	return (
		<Sheet
			title="使用权限与额度"
			wide
			close={close}
			busy={saving}
			footer={
				<>
					<button disabled={saving} onClick={close}>
						取消
					</button>
					<button className="primary" form="permissions" disabled={saving}>
						{saving ? "保存中…" : "保存"}
					</button>
				</>
			}
		>
			<form
				id="permissions"
				className="permissions"
				onSubmit={(e) => {
					e.preventDefault();
					const data = new FormData(e.currentTarget);
					const changes: Record<string, unknown> = { access_mode: data.get("mode") };
					for (const { key } of sets) {
						const entries = Array.from(data.entries()).filter(([name]) => name.startsWith(key + "."));
						changes[key] = Object.fromEntries(
							entries.map(([name, value]) => [name.split(".")[1], value ? Number(value) : null]),
						);
					}
					setError("");
					setSaving(true);
					void submit(changes)
						.then(close)
						.catch((e) => setError(e.message))
						.finally(() => setSaving(false));
				}}
			>
				<div className="inline">
					<Avatar kind="agent" name={agent.name} size={36} />
					<strong>{agent.name}</strong>
					<select name="mode" defaultValue={agent.access_mode} aria-label="使用权限">
						<option value="private">仅自己</option>
						<option value="friends_auto">好友可用</option>
						<option value="approval_required">逐人审批</option>
						<option value="share_link_auto">凭有效链接可用</option>
					</select>
				</div>
				<p className="hint">默认额度适用于新申请。选填项留空表示不限制。</p>
				<div className="quotaGrid">
					{sets.map(({ key, title, quota, global }) => {
						function field(name: keyof Quota, label: string, max: number, initial?: number) {
							return (
								<label>
									{label}
									<input
										name={key + "." + name}
										required={initial != null}
										type="number"
										min="1"
										max={max}
										step="1"
										placeholder="不限"
										defaultValue={quota?.[name] ?? initial}
									/>
								</label>
							);
						}
						return (
							<fieldset key={key}>
								<legend>{title}</legend>
								{field("daily_requests", "每日上限", global ? 100000 : 10000, global ? 200 : 20)}
								{field("monthly_requests", "每月上限", 10000000)}
								{field("max_concurrent", "最大并发", global ? 50 : 10, global ? 3 : 1)}
								{global ? (
									field("total_tokens", "累计 Token 上限", 1e12)
								) : (
									<>
										{field("total_requests", "累计调用上限", 1e8)}
										{field("requests_per_minute", "每分钟上限", 6000)}
									</>
								)}
							</fieldset>
						);
					})}
				</div>
				{error && <p role="alert">{error}</p>}
			</form>
		</Sheet>
	);
}
function ChatMessage({
	m,
	activeConv,
	userId,
	tasks,
	run,
	openTask,
	download,
	setReply,
}: {
	m: Message;
	activeConv: Conversation;
	userId: string;
	tasks: TaskInfo[];
	run: (action: () => Promise<unknown>) => void;
	openTask: (id: string) => Promise<void>;
	download: (key: string, name: string) => Promise<void>;
	setReply: (m: Message) => void;
}) {
	const mine = m.sender_id === userId;
	const sender = activeConv.members.find((p) => p.principal_id === m.sender_id);
	const label = sender?.display_name || sender?.handle || (m.sender_type === "agent" ? "Agent" : "成员");
	const meta = metaOf(m);
	const card = m.type === "task_card";
	const status = String(meta.status);
	const currentTask = card ? tasks.find((t) => t.task_id === meta.task_id) : null;
	const groupLabel = !mine && activeConv.type === "group";
	return (
		<div className={"message" + (mine ? " mine" : "")}>
			{!mine && <Avatar name={label} kind={m.sender_type} size={34} />}
			<div className="messageBody">
				{groupLabel && (
					<div className="sender">
						<strong>{label}</strong>
						{m.sender_type === "agent" && <span className="tag">Agent</span>}
						<time>{chatTime(m.created_at)}</time>
					</div>
				)}
				{typeof meta.quote === "string" && <div className="quote">{meta.quote}</div>}
				{card ? (
					<article className="card">
						<div className="cardTitle">
							<TaskIcon status={status} />
							<strong>{taskLabels[status] || "任务"}</strong>
						</div>
						{currentTask?.title && currentTask.title !== m.content && <strong>{currentTask.title}</strong>}
						<p>{m.content}</p>
						{(currentTask || meta.caller_user_id === userId || meta.owner_user_id === userId) && (
							<button className="card-action" onClick={() => run(() => openTask(String(meta.task_id)))}>
								{status === "completed" ? "查看完整结果" : "查看任务详情"}
								<Icon name="next" size={15} />
							</button>
						)}
					</article>
				) : m.type === "agent_card" ? (
					<article className="card">
						<div className="cardTitle">
							<Avatar kind="agent" name="Agent" size={36} />
							<strong>{String(meta.name || m.content)}</strong>
							<span className="tag">Agent</span>
						</div>
						{typeof meta.description === "string" && <p>{meta.description}</p>}
						<button
							className="card-action"
							onClick={() =>
								run(async () => {
									if (typeof meta.share_url === "string") {
										const url = new URL(meta.share_url, location.origin);
										if (url.origin === location.origin && url.pathname.startsWith("/a/")) {
											location.assign("/web" + url.pathname + url.search);
											return;
										}
									}
									if (typeof meta.slug === "string")
										location.assign("/web/a/" + encodeURIComponent(meta.slug));
									else throw new Error("该名片暂时无法打开");
								})
							}
						>
							查看 Agent 名片
							<Icon name="next" size={15} />
						</button>
					</article>
				) : m.type === "media" && typeof meta.key === "string" ? (
					<button
						className="file"
						onClick={() => run(() => download(String(meta.key), String(meta.name || m.content)))}
					>
						<Icon name="file" />
						{m.content}
						{typeof meta.size === "number" && <small>{Math.ceil(meta.size / 1024)} KB</small>}
					</button>
				) : (
					<div className="bubble">
						{m.type === "markdown" || m.sender_type === "agent" ? <Report text={m.content} /> : m.content}
					</div>
				)}
				{!groupLabel && <time>{chatTime(m.created_at)}</time>}
			</div>
			<button
				className="icon reply"
				title="引用回复"
				aria-label="引用回复"
				onClick={() => {
					setReply(m);
				}}
			>
				<Icon name="reply" size={16} />
			</button>
		</div>
	);
}
export function App() {
	const [user, setUser] = useState<User | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	// Login & onboarding state
	const [email, setEmail] = useState("");
	const [otpSent, setOtpSent] = useState(false);
	const [code, setCode] = useState("");
	const [devCode, setDevCode] = useState<string | null>(null);
	const [handleInput, setHandleInput] = useState("");
	const [displayNameInput, setDisplayNameInput] = useState("");

	// Main workspace state
	const [tab, setTab] = useState<"chats" | "friends" | "agents" | "tasks" | "settings">(
		friendInvite ? "friends" : "chats",
	);
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [activeConvId, setActiveConvId] = useState<string | null>(null);
	const [messages, setMessages] = useState<Message[]>([]);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const draft = activeConvId ? drafts[activeConvId] || "" : "";
	const setDraft = (value: string) => {
		if (activeConvId) setDrafts((prev) => ({ ...prev, [activeConvId]: value }));
	};
	const [reply, setReply] = useState<Message | null>(null);
	const composer = useRef<HTMLTextAreaElement>(null);
	const [removal, setRemoval] = useState<Conversation | null>(null);
	const [removing, setRemoving] = useState(false);
	const [profile, setProfile] = useState<PublicAgentPreview | null>(null);
	const [conversationTasks, setConversationTasks] = useState(false);
	const [found, setFound] = useState<User[] | null>(null);
	const [outgoing, setOutgoing] = useState<FriendItem[]>([]);
	const [copied, setCopied] = useState(false);
	const [uploading, setUploading] = useState(false);
	const picker = useRef<HTMLInputElement>(null);

	const [friends, setFriends] = useState<FriendItem[]>([]);
	const [incomingFriends, setIncomingFriends] = useState<FriendItem[]>([]);
	const [friendHandle, setFriendHandle] = useState(friendInvite ?? "");

	const [editing, setEditing] = useState<AgentItem | null>(null);
	const [agents, setAgents] = useState<AgentItem[]>([]);
	const [incomingGrants, setIncomingGrants] = useState<GrantItem[]>([]);
	const [myGrants, setMyGrants] = useState<GrantItem[]>([]);
	const [adding, setAdding] = useState(false);
	const [lastShareUrl, setLastShareUrl] = useState<string | null>(null);

	// Public /web/a/:slug preview
	const sharedTarget = useMemo(() => parseWebAgentLink(), []);
	const [publicAgent, setPublicAgent] = useState<PublicAgentPreview | null>(null);
	const [search, setSearch] = useState("");
	const [group, setGroup] = useState<"create" | "invite" | null>(null);
	const [tasks, setTasks] = useState<TaskInfo[]>([]);
	const [task, setTask] = useState<TaskInfo | null>(null);
	const [input, setInput] = useState("");
	const end = useRef<HTMLDivElement>(null);
	const active = useRef(activeConvId);
	const visibleId = tab === "chats" && !publicAgent ? activeConvId : null;
	active.current = visibleId;
	useLayoutEffect(() => {
		const field = composer.current;
		if (!field) return;
		field.style.height = "auto";
		field.style.height = field.scrollHeight + "px";
	}, [draft, visibleId]);
	useEffect(() => {
		setError(null);
	}, [group, adding, task?.task_id, conversationTasks, editing, tab, lastShareUrl]);
	const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
	const run = (action: () => Promise<unknown>) => {
		setError(null);
		void action().catch(report);
	};
	const openTask = async (id: string) => {
		const detail = await apiFetch<{ task: TaskInfo }>(`/api/v1/tasks/${id}`);
		setInput("");
		setTask(detail.task);
	};

	const refreshWorkspace = useCallback(async () => {
		const [cRes, fRes, aRes, gIn, gMine, tRes] = await Promise.all([
			apiFetch<{ conversations: Conversation[] }>("/api/v1/conversations"),
			apiFetch<{ friends: FriendItem[]; incoming: FriendItem[]; outgoing: FriendItem[] }>("/api/v1/friends"),
			apiFetch<{ agents: AgentItem[] }>("/api/v1/agents"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/incoming"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/mine"),
			apiFetch<{ tasks: TaskInfo[] }>("/api/v1/tasks"),
		]);
		setTasks(tRes.tasks);
		setConversations(cRes.conversations);
		setActiveConvId((current) =>
			cRes.conversations.some((c) => c.conversation_id === current && c.is_hidden) ? null : current,
		);
		setFriends(fRes.friends);
		setOutgoing(fRes.outgoing);
		setIncomingFriends(fRes.incoming);
		setAgents(aRes.agents);
		setIncomingGrants(gIn.grants);
		setMyGrants(gMine.grants);
	}, []);

	useEffect(() => {
		(async () => {
			if (sharedTarget) {
				try {
					const pub = await apiFetch<{ agent: PublicAgentPreview }>(
						`/api/v1/public/agents/${encodeURIComponent(sharedTarget.slug)}${sharedTarget.token ? `?t=${encodeURIComponent(sharedTarget.token)}` : ""}`,
						{ auth: false },
					);
					setPublicAgent(pub.agent);
				} catch {
					setPublicAgent(null);
				}
			}

			if (loadSession()) {
				try {
					const me = await apiFetch<{ user: User }>("/api/v1/auth/me");
					setUser(me.user);
					if (me.user.handle) {
						await refreshWorkspace();
					}
				} catch {
					if (!loadSession()) setUser(null);
				}
			}
			setLoading(false);
		})();
	}, [refreshWorkspace, sharedTarget]);

	// A single inbox connection delivers both new messages and in-place card edits.
	const history = useCallback(async (id: string) => {
		let since = 0;
		const items: Message[] = [];
		for (;;) {
			const page = await apiFetch<{ messages: Message[]; latest_seq: number }>(
				`/api/v1/conversations/${id}/messages?since_seq=${since}&limit=200`,
			);
			if (active.current !== id) return;
			items.push(...page.messages);
			since = items.at(-1)?.seq ?? 0;
			if (!page.messages.length || since >= page.latest_seq) break;
		}
		setMessages((current) => [...items, ...current.filter((m) => m.conversation_id === id && m.seq > since)]);
		if (since && !document.hidden) {
			await apiFetch(`/api/v1/conversations/${id}/read`, { body: { last_read_seq: since } });
			setConversations((prev) =>
				prev.map((c) => (c.conversation_id === id && c.latest_seq <= since ? { ...c, unread_count: 0 } : c)),
			);
		}
	}, []);
	useEffect(() => {
		setMessages([]);
		if (visibleId && user) void history(visibleId).catch(report);
	}, [visibleId, user, history]);
	useEffect(() => setReply(null), [activeConvId]);
	useEffect(() => {
		end.current?.scrollIntoView({ block: "end" });
	}, [messages.length, activeConvId]);
	useEffect(() => {
		if (!user?.handle) return;
		let socket: WebSocket | undefined;
		let cancelled = false;
		let retry: number | undefined;
		let update: number | undefined;
		const sync = () => {
			if (active.current) void history(active.current).catch(report);
			void refreshWorkspace().catch(report);
		};
		const connect = async () => {
			try {
				await apiFetch("/api/v1/auth/me");
				const session = loadSession();
				if (!session || cancelled) return;
				const url = new URL("/api/v1/inbox/ws", location.href);
				url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
				url.searchParams.set("token", session.accessToken);
				socket = new WebSocket(url);
				socket.onopen = sync;
				socket.onmessage = (e) => {
					if (e.data === "pong" || cancelled) return;
					const { event, payload } = JSON.parse(e.data);
					if (event === "inbox.connected") return;
					if (event === "session.revoked") {
						if (loadSession()?.sessionId === session.sessionId) {
							saveSession(null);
							location.reload();
						}
						return;
					}
					if (event === "message.updated" || event === "message.created") {
						const msg = payload as Message;
						if (msg.conversation_id === active.current) {
							setMessages((prev) =>
								[...prev.filter((m) => m.message_id !== msg.message_id), msg].sort((a, b) => a.seq - b.seq),
							);
							if (!document.hidden && event === "message.created")
								void apiFetch(`/api/v1/conversations/${msg.conversation_id}/read`, {
									body: { last_read_seq: msg.seq },
								}).catch(report);
						}
					}
					clearTimeout(update);
					update = window.setTimeout(() => {
						void refreshWorkspace().catch(report);
					}, 250);
				};
				socket.onclose = () => {
					if (!cancelled) retry = window.setTimeout(connect, 1800);
				};
			} catch (e) {
				if (cancelled) return;
				if (!loadSession()) {
					setUser(null);
					setActiveConvId(null);
				} else retry = window.setTimeout(connect, 3000);
			}
		};
		void connect();
		const visible = () => {
			if (!document.hidden) sync();
		};
		document.addEventListener("visibilitychange", visible);
		return () => {
			cancelled = true;
			clearTimeout(retry);
			clearTimeout(update);
			socket?.close();
			document.removeEventListener("visibilitychange", visible);
		};
	}, [user, refreshWorkspace, history]);
	useEffect(() => {
		if (!task || !["submitted", "queued", "working", "input-required"].includes(task.status)) return;
		const timer = window.setInterval(() => {
			void apiFetch<{ task: TaskInfo }>(`/api/v1/tasks/${task.task_id}`)
				.then((result) => {
					setTask((prev) => (prev?.task_id === result.task.task_id ? result.task : prev));
				})
				.catch(report);
		}, 4000);
		return () => clearInterval(timer);
	}, [task?.task_id, task?.status]);

	async function handleSendOtp() {
		setError(null);
		try {
			const res = await apiFetch<{ dev_code?: string }>("/api/v1/auth/email/send", {
				body: { email },
				auth: false,
			});
			setOtpSent(true);
			if (res.dev_code) setDevCode(res.dev_code);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to send OTP");
		}
	}

	async function handleVerifyOtp() {
		setError(null);
		try {
			const res = await apiFetch<{
				user: User;
				session_id: string;
				access_token: string;
				refresh_token: string;
			}>("/api/v1/auth/email/verify", {
				body: { email, code, platform: "web", device_name: "Web Browser" },
				auth: false,
			});
			saveSession({
				sessionId: res.session_id,
				accessToken: res.access_token,
				refreshToken: res.refresh_token,
				userId: res.user.user_id,
			});
			setUser(res.user);
			if (res.user.handle) {
				await refreshWorkspace();
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Verification failed");
		}
	}

	async function handleSaveProfile() {
		setError(null);
		try {
			const cleaned = handleInput.trim().toLowerCase().replace(/^@/, "");
			const res = await apiFetch<{ user: User }>("/api/v1/auth/profile", {
				method: "PATCH",
				body: {
					handle: cleaned,
					display_name: displayNameInput.trim() || cleaned,
				},
			});
			setUser(res.user);
			await refreshWorkspace();
		} catch (err) {
			setError(err instanceof Error ? err.message : "Profile update failed");
		}
	}

	async function download(key: string, name: string) {
		const { url } = await apiFetch<{ url: string }>("/api/v1/media/download", { body: { key } });
		const response = await fetch(url, { credentials: "omit" });
		if (!response.ok) throw new Error("文件下载失败，请重试");
		const link = document.createElement("a");
		link.href = URL.createObjectURL(await response.blob());
		link.download = name;
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 30000);
	}

	async function upload(file: File) {
		if (!activeConvId || uploading) return;
		if (!file.size || file.size > 50 * 1024 * 1024) throw new Error("请选择不超过 50 MB 的非空文件");
		setUploading(true);
		try {
			const { size, name } = file;
			const { url, key } = await apiFetch<{ url: string; key: string }>("/api/v1/media/upload", {
				body: { conversation_id: activeConvId, size, name },
			});
			const put = await fetch(url, { method: "PUT", body: file, credentials: "omit" });
			if (!put.ok) throw new Error("文件上传失败，请重试");
			if (loadSession()?.userId === user?.user_id)
				await sendMessage(name, { type: "media", metadata_json: JSON.stringify({ key, size, name }) });
		} finally {
			setUploading(false);
		}
	}

	async function sendMessage(content: string, extra: Record<string, string> = {}) {
		const sent = await apiFetch<{ message: Message; agent_error?: string }>(
			`/api/v1/conversations/${activeConvId}/messages`,
			{
				body: {
					client_msg_id: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
					content,
					...extra,
				},
			},
		);
		if (sent.agent_error)
			setError(sent.agent_error === "grant_required" ? "请先申请使用授权" : sent.agent_error);
		if (active.current === activeConvId)
			setMessages((prev) =>
				prev.some((m) => m.message_id === sent.message.message_id) ? prev : [...prev, sent.message],
			);
	}
	function grantCard(g: GrantItem) {
		const decide = (decision: "approve" | "reject") =>
			run(async () => {
				await apiFetch(`/api/v1/grants/${g.grant_id}/decide`, { body: { decision } });
				await refreshWorkspace();
			});
		return (
			<article className="approval" key={g.grant_id}>
				<strong>
					{g.grantee_display_name || g.grantee_handle} 申请使用 {g.agent_name}
				</strong>
				{g.request_note && <p>{g.request_note}</p>}
				<small>每日 {g.quota_limit?.daily_requests ?? 20} 次</small>
				<div className="actions">
					<button onClick={() => decide("reject")}>拒绝</button>
					<button onClick={() => decide("approve")}>同意申请</button>
				</div>
			</article>
		);
	}

	async function handleSendMessage() {
		if (!activeConvId || !draft.trim()) return;
		const content = draft.trim();
		setDraft("");
		try {
			setReply(null);
			await sendMessage(
				content,
				reply
					? {
							metadata_json: JSON.stringify({
								reply_to: reply.message_id,
								quote: Array.from(reply.content).slice(0, 100).join(""),
							}),
						}
					: {},
			);
		} catch (err) {
			setDrafts((prev) => ({ ...prev, [activeConvId]: prev[activeConvId] || content }));
			if (active.current === activeConvId) setReply((prev) => prev ?? reply);
			report(err);
		}
	}

	async function handleClaimPublicAgent() {
		if (!publicAgent) return;
		try {
			const res = await apiFetch<{ status: string }>(
				`/api/v1/agents/${publicAgent.agent_id}/grants/request`,
				{ body: { share_token: sharedTarget?.token || undefined } },
			);
			await refreshWorkspace();
			if (res.status === "active" || res.status === "owner") {
				const dm = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/agent-dm", {
					body: { agent_id: publicAgent.agent_id },
				});
				window.history.replaceState({}, "", "/");
				setPublicAgent(null);
				await refreshWorkspace();
				setTab("chats");
				selectChat(dm.conversation_id);
			} else {
				alert("使用申请已提交，等待 Agent 主人审批。");
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : "Request failed");
		}
	}

	if (loading) {
		return <div style={{ padding: 40, fontFamily: "system-ui" }}>加载 StratChat...</div>;
	}

	if (!user) {
		return (
			<main className="authWrap">
				{publicAgent && (
					<div className="previewBanner">
						<div style={{ fontSize: 12, color: "#047857", fontWeight: 600 }}>
							{publicAgent.online ? "在线" : "离线"} ·{" "}
							{publicAgent.transport_type === "local_harness" ? "本机 Harness" : "A2A Agent"}
						</div>
						<h2 style={{ margin: "6px 0" }}>{publicAgent.name}</h2>
						<p style={{ margin: 0, color: "#475569", fontSize: 14 }}>
							{publicAgent.description || "登录后即可申请使用并与该 Agent 对话"}
						</p>
					</div>
				)}
				<div className="authCard">
					<img src="/favicon-192.png" alt="" width="52" />
					<h1 style={{ margin: "0 0 6px" }}>StratChat</h1>
					<p style={{ margin: "0 0 20px", color: "#64748b", fontSize: 14 }}>
						真人好友 · 分享个人 Agent · 连接任意 A2A Agent
					</p>
					<input
						className="field"
						placeholder="输入邮箱地址"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
					{otpSent ? (
						<>
							<input
								className="field"
								placeholder="6 位邮箱验证码"
								value={code}
								onChange={(e) => setCode(e.target.value)}
							/>
							{devCode && (
								<div style={{ fontSize: 12, color: "#0f766e", marginBottom: 10 }}>
									开发模式验证码：<strong>{devCode}</strong>
								</div>
							)}
							<button className="primary" onClick={handleVerifyOtp}>
								登录
							</button>
						</>
					) : (
						<button className="primary" onClick={handleSendOtp}>
							发送 6 位验证码
						</button>
					)}
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	if (!user.handle) {
		return (
			<main className="authWrap">
				<div className="authCard">
					<h2>设置用户名 / ID</h2>
					<input
						className="field"
						placeholder="用户名 / ID（如 ryan）"
						value={handleInput}
						onChange={(e) => setHandleInput(e.target.value)}
					/>
					<input
						className="field"
						placeholder="显示昵称"
						value={displayNameInput}
						onChange={(e) => setDisplayNameInput(e.target.value)}
					/>
					<button className="primary" onClick={handleSaveProfile}>
						完成进入
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	const activeConv =
		tab === "chats" ? conversations.find((c) => c.conversation_id === activeConvId) : undefined;
	const name = user.display_name || user.handle;
	const pending = incomingGrants.filter((g) => g.status === "pending");
	const shared = myGrants.filter((g) => g.status === "active");
	const tabs = [
		["chats", "消息", conversations.reduce((sum, c) => sum + c.unread_count, 0)],
		["friends", "联系人", incomingFriends.length],
		["agents", "Agents", pending.length],
		["tasks", "任务", 0],
		["settings", "设置", 0],
	] as const;
	const query = search.trim().toLowerCase();
	const results = conversations.filter((c) =>
		!query
			? !c.is_hidden
			: chatTitle(c, user.user_id).toLowerCase().includes(query) ||
				c.members.some(
					(m) =>
						m.principal_id !== user.user_id &&
						(m.handle?.toLowerCase().includes(query.replace(/^@/, "")) ||
							m.display_name?.toLowerCase().includes(query)),
				),
	);
	const directPeers = new Set(
		conversations.filter((c) => c.type !== "group").flatMap((c) => c.members.map((m) => m.principal_id)),
	);
	const matches = query
		? [
				...friends.map((f) => ({
					id: f.user.user_id,
					label: f.user.display_name || f.user.handle || "好友",
					handle: f.user.handle,
					agent: false,
				})),
				...agents
					.filter((a) => a.status === "active")
					.map((a) => ({ id: a.agent_id, label: a.name, handle: a.slug, agent: true })),
				...shared.map((g) => ({ id: g.agent_id, label: g.agent_name, handle: g.agent_slug, agent: true })),
			].filter(
				(p) =>
					!directPeers.has(p.id) &&
					(p.label.toLowerCase().includes(query) ||
						p.handle?.toLowerCase().includes(query.replace(/^@/, ""))),
			)
		: [];
	const peer = activeConv?.members.find((m) => m.principal_id !== user.user_id);
	const owned = agents.find((a) => a.agent_id === peer?.principal_id);
	const chatAgents = activeConv?.members.filter((m) => m.principal_type === "agent") ?? [];
	const title = activeConv ? chatTitle(activeConv, user.user_id) : "";
	const closePublic = () => {
		if (publicAgent) window.history.replaceState({}, "", "/");
		setPublicAgent(null);
	};
	const selectChat = (id: string) => {
		const show = () => {
			closePublic();
			setTab("chats");
			setActiveConvId(id);
		};
		if (conversations.some((c) => c.conversation_id === id && c.is_hidden)) {
			run(async () => {
				await apiFetch("/api/v1/conversations/" + id + "/visibility", { body: { hidden: false } });
				await refreshWorkspace();
				setSearch("");
				show();
			});
		} else show();
	};
	const removeChat = (chat: Conversation) =>
		run(async () => {
			setRemoving(true);
			try {
				await apiFetch("/api/v1/conversations/" + chat.conversation_id + "/visibility", {
					body: { hidden: true, through_seq: chat.latest_seq },
				});
				setSearch("");
			} finally {
				setRemoving(false);
				setRemoval(null);
				await refreshWorkspace();
			}
		});
	const startChat = (id: string, agent = false, newThread = false) =>
		run(async () => {
			const dm = await apiFetch<{ conversation_id: string }>(
				"/api/v1/conversations/" + (agent ? "agent-dm" : "dm"),
				{ body: agent ? { agent_id: id, new_thread: newThread } : { peer_user_id: id } },
			);
			await refreshWorkspace();
			setSearch("");
			selectChat(dm.conversation_id);
		});
	const loggedOut = () =>
		run(async () => {
			await apiFetch("/api/v1/auth/logout", { method: "POST" }).catch(() => {});
			saveSession(null);
			location.replace("/");
		});
	const groupChat = group === "invite" ? activeConv : undefined;
	const availableFriends = friends.filter(
		(f) => !groupChat?.members.some((m) => m.principal_id === f.user.user_id),
	);
	const availableAgents = [
		...agents.filter((a) => a.status === "active"),
		...shared.filter((g) => g.allow_group_invite).map((g) => ({ agent_id: g.agent_id, name: g.agent_name })),
	].filter((a) => !groupChat?.members.some((m) => m.principal_id === a.agent_id));
	const notice = error && (
		<button role="alert" className="error" onClick={() => setError(null)}>
			{error}
			<Icon name="close" size={16} />
		</button>
	);

	return (
		<div className={"workspace" + (activeConv || publicAgent ? " selected" : "")}>
			{removal && (
				<Sheet
					title="删除会话？"
					busy={removing}
					close={() => setRemoval(null)}
					footer={
						<>
							<button disabled={removing} onClick={() => setRemoval(null)}>
								取消
							</button>
							<button className="danger" disabled={removing} onClick={() => removeChat(removal)}>
								删除会话
							</button>
						</>
					}
				>
					<p>
						仅从你的消息列表移除「{chatTitle(removal, user.user_id)}
						」，保留聊天记录。收到新消息或搜索并打开后，会话会重新出现。
					</p>
				</Sheet>
			)}
			{!group && !task && !adding && !editing && !conversationTasks && !lastShareUrl && notice}
			{profile && (
				<Sheet title="Agent 详情" close={() => setProfile(null)}>
					<div className="empty preview">
						<Avatar name={profile.name} kind="agent" size={68} />
						<h2>{profile.name}</h2>
						<small>
							@{profile.slug} · {profile.online ? "在线" : "离线"}
						</small>
						{profile.description && <p>{profile.description}</p>}
						{profile.owner && <small>由 {profile.owner.display_name || profile.owner.handle} 创建</small>}
					</div>
					{owned && (
						<button
							className="card-action"
							onClick={() => {
								setProfile(null);
								setEditing(owned);
							}}
						>
							使用权限与额度
							<Icon name="next" size={15} />
						</button>
					)}
				</Sheet>
			)}
			{group && (
				<Sheet
					title={groupChat ? "成员与邀请" : "发起群聊"}
					close={() => setGroup(null)}
					footer={
						<>
							<button onClick={() => setGroup(null)}>{groupChat ? "完成" : "取消"}</button>
							{(!groupChat || availableFriends.length > 0) && (
								<button form="group" className="primary">
									{groupChat ? "邀请" : "创建"}
								</button>
							)}
						</>
					}
				>
					{notice}
					{groupChat && (
						<>
							<h3>群成员 · {groupChat.members.length}</h3>
							<div className="list">
								{groupChat.members.map((m) => (
									<div className="row" key={m.principal_id}>
										<Avatar name={m.display_name || m.handle || "成员"} kind={m.principal_type} size={32} />
										{m.display_name || m.handle}
										{m.principal_type === "agent" && <span className="tag">Agent</span>}
									</div>
								))}
							</div>
							{availableAgents.length > 0 && (
								<>
									<h3>添加 Agent</h3>
									<div className="list">
										{availableAgents.map((a) => (
											<button
												className="row"
												key={a.agent_id}
												onClick={() =>
													run(async () => {
														await apiFetch("/api/v1/conversations/" + groupChat.conversation_id + "/agents", {
															body: { agent_id: a.agent_id },
														});
														await refreshWorkspace();
														setGroup(null);
													})
												}
											>
												<Avatar name={a.name} kind="agent" size={32} />
												<strong>{a.name}</strong>
												<Icon name="add" />
											</button>
										))}
									</div>
								</>
							)}
						</>
					)}
					<form
						id="group"
						onSubmit={(event) => {
							event.preventDefault();
							const form = new FormData(event.currentTarget);
							const member_user_ids = form.getAll("members");
							if (groupChat && !member_user_ids.length) {
								setError("请选择要邀请的好友");
								return;
							}
							run(async () => {
								let id = groupChat?.conversation_id;
								if (id)
									await apiFetch("/api/v1/conversations/" + id + "/members", { body: { member_user_ids } });
								else {
									const c = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/groups", {
										body: { title: form.get("name"), member_user_ids },
									});
									id = c.conversation_id;
								}
								await refreshWorkspace();
								selectChat(id);
								setGroup(null);
							});
						}}
					>
						{!groupChat && (
							<input required maxLength={80} pattern=".*\S.*" name="name" placeholder="群聊名称" />
						)}
						{availableFriends.length > 0 && (
							<>
								<h3>邀请好友</h3>
								<div className="list">
									{availableFriends.map((f) => (
										<label className="row" key={f.friendship_id}>
											<Avatar size={32} name={f.user.display_name || f.user.handle || ""} />
											<strong>{f.user.display_name || f.user.handle}</strong>
											<input type="checkbox" name="members" value={f.user.user_id} />
										</label>
									))}
								</div>
							</>
						)}
					</form>
				</Sheet>
			)}

			{conversationTasks && (
				<Sheet title="会话任务" close={() => setConversationTasks(false)}>
					{!task && notice}
					<TaskList
						tasks={tasks.filter((t) => t.conversation_id === activeConvId)}
						open={(id) => run(() => openTask(id))}
					/>
				</Sheet>
			)}

			{task && (
				<Sheet
					title="任务详情"
					wide
					close={() => setTask(null)}
					footer={
						<>
							{["working", "queued", "submitted", "input-required"].includes(task.status) && (
								<button
									onClick={() =>
										run(async () => {
											await apiFetch(`/api/v1/tasks/${task.task_id}/cancel`, { method: "POST" });
											await openTask(task.task_id);
										})
									}
								>
									取消任务
								</button>
							)}
							{conversations.some((c) => c.conversation_id === task.conversation_id) && (
								<button
									onClick={() => {
										setConversationTasks(false);
										setTab("chats");
										selectChat(task.conversation_id);
										setTask(null);
									}}
								>
									打开会话
								</button>
							)}
							<button className="primary" onClick={() => setTask(null)}>
								完成
							</button>
						</>
					}
				>
					{notice}
					<div className="cardTitle">
						<TaskIcon status={task.status} />
						<strong>{taskLabels[task.status]}</strong>
						<small>{task.agent_name}</small>
					</div>
					<h3>{task.title}</h3>
					<Report
						text={task.input_prompt || task.error_message || task.result_summary || task.progress_text}
					/>
					{task.artifacts?.map((a, i) => (
						<div key={i} className="artifact">
							<b>{a.name}</b>
							{a.parts?.map((part, index) =>
								part.file?.uri?.startsWith("r2://") ? (
									<button
										key={index}
										className="card-action"
										onClick={() =>
											run(() => download(part.file!.uri!.slice(5), part.file!.name || a.name || "文件"))
										}
									>
										{part.file.name || "下载文件"}
									</button>
								) : part.file?.uri?.startsWith("https://") ? (
									<a key={index} rel="noreferrer" href={part.file.uri} target="_blank">
										{part.file.name || "查看文件"}
									</a>
								) : (
									<Report key={index} text={part.text} />
								),
							)}
						</div>
					))}
					{task.steps?.map((step, i) => (
						<p className="step" key={i}>
							{taskLabels[step.status]} {step.detail}
						</p>
					))}
					{task.status === "input-required" &&
						(task.input_target === "owner_approval" ? task.owner_user_id : task.caller_user_id) ===
							user.user_id && (
							<>
								{task.input_target === "caller_input" && (
									<input
										className="field"
										placeholder="补充信息"
										value={input}
										onChange={(e) => setInput(e.target.value)}
									/>
								)}
								<button
									className="primary"
									onClick={() =>
										run(async () => {
											await apiFetch(`/api/v1/tasks/${task.task_id}/resume`, {
												body: { approved: true, text: input || undefined },
											});
											await openTask(task.task_id);
										})
									}
								>
									{task.input_target === "owner_approval" ? "批准继续" : "提交并继续"}
								</button>
							</>
						)}
				</Sheet>
			)}
			{editing && (
				<Permissions
					agent={editing}
					close={() => setEditing(null)}
					submit={async (body) => {
						await apiFetch("/api/v1/agents/" + editing.agent_id, { method: "PATCH", body });
						await refreshWorkspace();
					}}
				/>
			)}
			{adding && (
				<Sheet
					title="添加 Agent"
					close={() => setAdding(false)}
					footer={
						<>
							<button onClick={() => setAdding(false)}>取消</button>
							<button form="addAgent" className="primary">
								接入
							</button>
						</>
					}
				>
					{notice}
					<form
						id="addAgent"
						onSubmit={(event) => {
							event.preventDefault();
							const data = new FormData(event.currentTarget);
							run(async () => {
								await apiFetch("/api/v1/agents", {
									body: {
										slug: data.get("slug"),
										name: data.get("name"),
										transport_type: "a2a",
										a2a_endpoint_url: data.get("url"),
									},
								});
								await refreshWorkspace();
								setAdding(false);
							});
						}}
					>
						<h3>通过 A2A 连接</h3>
						<label>
							Agent 名称
							<input name="name" required placeholder="例如 Research Agent" />
						</label>
						<label>
							唯一标识 ID
							<input name="slug" required placeholder="例如 research_agent" />
						</label>
						<label>
							远端 A2A 地址
							<input name="url" required type="url" placeholder="https://agent.example.com" />
						</label>
						<p className="hint">如需接入本机 Harness，请在桌面端操作。</p>
					</form>
				</Sheet>
			)}
			{lastShareUrl && (
				<Sheet
					title="分享 Agent"
					close={() => setLastShareUrl(null)}
					footer={
						<>
							<button onClick={() => setLastShareUrl(null)}>完成</button>
							<button
								className="primary"
								onClick={() =>
									run(async () => {
										await navigator.clipboard.writeText(lastShareUrl);
										setCopied(true);
									})
								}
							>
								{copied ? "已复制" : "复制链接"}
							</button>
						</>
					}
				>
					{notice}
					<p>分享链接有效期为 7 天，最多可领取 20 次。</p>
					<input aria-label="分享链接" readOnly value={lastShareUrl} onFocus={(e) => e.target.select()} />
				</Sheet>
			)}

			<nav aria-label="主导航">
				<button
					className="profile"
					onClick={() => {
						closePublic();
						setTab("settings");
					}}
				>
					<Avatar name={name} size={36} />
					<span className="identity">
						<strong>{name}</strong>
						<small>@{user.handle}</small>
					</span>
				</button>
				{tabs.map(([key, label, count]) => (
					<button
						key={key}
						className={"navItem " + key}
						title={label}
						aria-label={label}
						aria-current={tab === key ? "page" : undefined}
						onClick={() => {
							closePublic();
							setTab(key);
						}}
					>
						<Icon name={key} size={20} />
						<span>{label}</span>
						<Badge count={count} />
					</button>
				))}
			</nav>
			{tab === "chats" ? (
				<>
					<Inbox>
						<header>
							<h1>消息</h1>
							<Menu label="新建" icon="compose">
								<button onClick={() => setGroup("create")}>
									<Icon name="friends" />
									发起群聊
								</button>
								<button
									onClick={() => {
										closePublic();
										setTab("friends");
									}}
								>
									<Icon name="add" />
									添加好友
								</button>
								<button
									onClick={() => {
										closePublic();
										setTab("agents");
									}}
								>
									<Icon name="agents" />
									查看 Agents
								</button>
								<button onClick={() => run(refreshWorkspace)}>
									<Icon name="refresh" />
									刷新
								</button>
							</Menu>
						</header>
						<label className="search">
							<Icon name="search" size={17} />
							<input
								type="search"
								aria-label="搜索会话"
								placeholder="搜索联系人、群聊或 Agent"
								value={search}
								onChange={(e) => setSearch(e.target.value)}
							/>
						</label>
						<div className="threads">
							{!query && pending.map(grantCard)}
							{results.map((c) => {
								const label = chatTitle(c, user.user_id);
								const sender =
									c.type === "group" &&
									c.members.find((m) => m.principal_id === c.last_sender_id)?.display_name;
								return (
									<button
										className="chatRow"
										key={c.conversation_id}
										aria-current={activeConvId === c.conversation_id && !publicAgent ? "true" : undefined}
										onClick={() => selectChat(c.conversation_id)}
										onContextMenu={(e) => {
											if (!c.is_hidden) {
												e.preventDefault();
												setRemoval(c);
											}
										}}
									>
										<Avatar name={label} kind={c.type} />
										<span className="identity">
											<span className="line">
												<strong>{label}</strong>
												{c.type === "dm_agent" && <span className="tag">Agent</span>}
												<time>{chatTime(c.updated_at)}</time>
											</span>
											<span className="line">
												<small>
													{c.is_hidden && "已移除 · "}
													{sender ? sender + "：" : ""}
													{c.last_preview || "暂无消息"}
												</small>
												<Badge count={c.unread_count} />
											</span>
										</span>
									</button>
								);
							})}
							{matches.map((p) => (
								<button key={p.id} className="chatRow" onClick={() => startChat(p.id, p.agent)}>
									<Avatar name={p.label} kind={p.agent ? "agent" : "user"} />
									<span className="identity">
										<strong>{p.label}</strong>
										<small>@{p.handle}</small>
									</span>
									<Icon name="chats" />
								</button>
							))}
							{!results.length && !matches.length && (
								<p className="empty">{query ? "没有匹配的会话" : "从联系人或 Agents 发起对话"}</p>
							)}
						</div>
					</Inbox>
					<main className="chat">
						{publicAgent ? (
							<div className="empty preview">
								<Avatar name={publicAgent.name} kind="agent" size={72} />
								<h2>{publicAgent.name}</h2>
								<small>
									@{publicAgent.slug} · {publicAgent.online ? "在线" : "离线"}
								</small>
								<p>{publicAgent.description}</p>
								<button className="primary" onClick={handleClaimPublicAgent}>
									领取 / 申请使用
								</button>
								<button onClick={closePublic}>返回消息</button>
							</div>
						) : activeConv ? (
							<div className="thread" key={activeConv.conversation_id}>
								<header>
									<button className="icon back" aria-label="返回消息" onClick={() => setActiveConvId(null)}>
										<Icon name="back" />
									</button>
									{activeConv.type === "dm_agent" && peer?.handle ? (
										<button
											className="agentTitle"
											aria-label="Agent 详情"
											onClick={() =>
												run(async () => {
													const result = await apiFetch<{ agent: PublicAgentPreview }>(
														"/api/v1/public/agents/" + encodeURIComponent(peer.handle!),
														{ auth: false },
													);
													if (active.current === activeConv.conversation_id) setProfile(result.agent);
												})
											}
										>
											<Avatar name={title} kind="agent" size={36} />
											<span className="identity">
												<strong>{title}</strong>
												<small>
													{owned
														? owned.status === "paused"
															? "已暂停"
															: (owned.online ? "在线" : "离线") + " · 我的 Agent"
														: "好友分享"}
												</small>
											</span>
										</button>
									) : (
										<div className="identity">
											<strong>{title}</strong>
											{activeConv.type === "group" && (
												<small>
													{activeConv.members.length} 位成员 · {chatAgents.length} 个 Agent
												</small>
											)}
										</div>
									)}
									{activeConv.type === "dm_agent" && peer && (
										<button
											className="icon"
											title="新建对话"
											aria-label="新建对话"
											onClick={() => startChat(peer.principal_id, true, true)}
										>
											<Icon name="compose" />
										</button>
									)}
									{activeConv.type === "group" && (
										<button
											className="icon"
											aria-label="成员与邀请"
											title="成员与邀请"
											onClick={() => setGroup("invite")}
										>
											<Icon name="friends" />
										</button>
									)}
									<Menu label="会话选项" icon="more">
										<button onClick={() => setConversationTasks(true)}>
											<Icon name="tasks" />
											会话任务
										</button>
										<button onClick={() => run(() => history(activeConv.conversation_id))}>
											<Icon name="refresh" />
											重新同步
										</button>
										<button className="danger" onClick={() => setRemoval(activeConv)}>
											<Icon name="trash" />
											删除会话
										</button>
									</Menu>
								</header>
								<div className="messages" role="log" aria-label="聊天消息">
									{messages
										.filter((m) => m.conversation_id === activeConvId)
										.map((m) => (
											<ChatMessage
												key={m.message_id}
												m={m}
												activeConv={activeConv}
												userId={user.user_id}
												tasks={tasks}
												run={run}
												openTask={openTask}
												download={download}
												setReply={(message) => {
													setReply(message);
													composer.current?.focus();
												}}
											/>
										))}
									{activeConv.type === "dm_human" &&
										pending
											.filter((g) => activeConv.members.some((m) => m.principal_id === g.grantee_user_id))
											.map(grantCard)}
									<div ref={end} />
								</div>
								<div className="composer">
									{reply && (
										<div className="replyPreview">
											<span>回复　{reply.content}</span>
											<button className="icon" aria-label="取消引用" onClick={() => setReply(null)}>
												<Icon name="close" size={15} />
											</button>
										</div>
									)}
									<input
										type="file"
										ref={picker}
										hidden
										onChange={(e) => {
											const f = e.target.files?.[0];
											e.target.value = "";
											if (f) run(() => upload(f));
										}}
									/>
									<Menu label="更多操作" icon="add" placement="above">
										<button disabled={uploading} onClick={() => picker.current?.click()}>
											<Icon name="file" />
											{uploading ? "上传中…" : "发送图片或文件"}
										</button>
										{activeConv.type === "group" && (
											<button onClick={() => setGroup("invite")}>
												<Icon name="friends" />
												邀请群成员
											</button>
										)}
										{activeConv.type === "group" &&
											chatAgents
												.filter((m) => m.handle)
												.map((m) => (
													<button
														key={m.principal_id}
														onClick={() => {
															setDraft(draft + "@" + m.handle + " ");
															composer.current?.focus();
														}}
													>
														<Avatar name="Agent" kind="agent" size={20} />@{m.display_name || m.handle}
													</button>
												))}
										<button onClick={() => setConversationTasks(true)}>
											<Icon name="tasks" />
											查看任务
										</button>
									</Menu>
									<textarea
										aria-label="输入消息"
										placeholder={
											activeConv.type === "group" ? "输入消息或 @Agent" : "向 " + title + " 发送消息"
										}
										rows={1}
										ref={composer}
										value={draft}
										onChange={(e) => setDraft(e.target.value)}
										onKeyDown={(e) => {
											if (
												e.key === "Enter" &&
												!e.shiftKey &&
												!e.nativeEvent.isComposing &&
												e.keyCode !== 229
											) {
												e.preventDefault();
												void handleSendMessage();
											}
										}}
									/>
									<button
										className="send"
										aria-label="发送"
										title="发送 (Enter)，换行 (Shift + Enter)"
										disabled={!draft.trim()}
										onClick={handleSendMessage}
									>
										<Icon name="send" size={20} />
									</button>
								</div>
							</div>
						) : (
							<div className="empty placeholder">
								<Icon name="chats" size={50} />
								<h2>选择会话</h2>
							</div>
						)}
					</main>
				</>
			) : (
				<main className="page">
					<header>
						<h1>{tabs.find(([key]) => key === tab)?.[1]}</h1>
						{tab === "friends" && (
							<button onClick={() => setGroup("create")}>
								<Icon name="friends" size={16} />
								发起群聊
							</button>
						)}
						{tab === "agents" && (
							<button className="primary" onClick={() => setAdding(true)}>
								<Icon name="add" size={16} />
								添加 Agent
							</button>
						)}
					</header>
					<div className="pageScroll">
						<div className="pageContent">
							{tab === "tasks" && <TaskList tasks={tasks} open={(id) => run(() => openTask(id))} />}
							{tab === "settings" && (
								<>
									<h3>我的账号</h3>
									<div className="list">
										<div className="row">
											<Avatar name={name} size={48} />
											<div className="identity">
												<strong>{name}</strong>
												<small>@{user.handle}</small>
											</div>
										</div>
										{user.email && (
											<div className="row">
												<strong>邮箱</strong>
												{user.email}
											</div>
										)}
										<div className="row">
											<strong>当前设备</strong>Web 浏览器
										</div>
									</div>
									<button className="danger logout" onClick={loggedOut}>
										退出登录
									</button>
								</>
							)}
							{tab === "friends" && (
								<>
									<h3>添加好友</h3>
									<form
										className="inline"
										onSubmit={(e) => {
											e.preventDefault();
											run(async () => {
												const result = await apiFetch<{ users: User[] }>(
													"/api/v1/friends/search?q=" + encodeURIComponent(friendHandle.trim()),
												);
												setFound(result.users);
											});
										}}
									>
										<input
											type="search"
											placeholder="搜索 @用户名或邮箱"
											value={friendHandle}
											onChange={(e) => {
												setFriendHandle(e.target.value);
												setFound(null);
											}}
										/>
										<button className="primary" disabled={friendHandle.trim().replace(/^@/, "").length < 2}>
											搜索
										</button>
									</form>
									{found && (
										<div className="list">
											{!found.length && <p className="empty">未找到用户</p>}
											{found.map((u) => (
												<div className="row" key={u.user_id}>
													<Avatar size={36} name={u.display_name || u.handle || ""} />
													<div className="identity">
														<strong>{u.display_name || u.handle}</strong>
														<small>@{u.handle}</small>
													</div>
													{friends.some((f) => f.user.user_id === u.user_id) ? (
														<button onClick={() => startChat(u.user_id)}>私聊</button>
													) : (
														<button
															onClick={() =>
																run(async () => {
																	await apiFetch("/api/v1/friends/requests", {
																		body: { target_user_id: u.user_id },
																	});
																	setFound(null);
																	setFriendHandle("");
																	await refreshWorkspace();
																})
															}
														>
															发送申请
														</button>
													)}
												</div>
											))}
										</div>
									)}
									{incomingFriends.length > 0 && (
										<>
											<h3>好友申请</h3>
											<div className="list">
												{incomingFriends.map((r) => (
													<div className="row" key={r.friendship_id}>
														<Avatar name={r.user.display_name || r.user.handle || ""} />
														<div className="identity">
															<strong>{r.user.display_name || r.user.handle}</strong>
															<small>{r.note || "@" + r.user.handle}</small>
														</div>
														{(["reject", "accept"] as const).map((decision) => (
															<button
																key={decision}
																className={decision === "accept" ? "primary" : "danger"}
																onClick={() =>
																	run(async () => {
																		await apiFetch(
																			"/api/v1/friends/requests/" + r.friendship_id + "/" + decision,
																			{ method: "POST" },
																		);
																		await refreshWorkspace();
																	})
																}
															>
																{decision === "accept" ? "同意" : "拒绝"}
															</button>
														))}
													</div>
												))}
											</div>
										</>
									)}
									<h3>好友 · {friends.length}</h3>
									<div className="list">
										{!friends.length && <p className="empty">暂无好友</p>}
										{friends.map((f) => (
											<button className="row" key={f.friendship_id} onClick={() => startChat(f.user.user_id)}>
												<Avatar name={f.user.display_name || f.user.handle || ""} size={38} />
												<span className="identity">
													<strong>{f.user.display_name || f.user.handle}</strong>
													<small>@{f.user.handle}</small>
												</span>
												<Icon name="chats" />
											</button>
										))}
									</div>
									{outgoing.length > 0 && (
										<>
											<h3>已发送申请</h3>
											<div className="list">
												{outgoing.map((f) => (
													<div className="row" key={f.friendship_id}>
														<Avatar name={f.user.display_name || f.user.handle || ""} size={34} />
														<strong>{f.user.display_name || f.user.handle}</strong>
														<small>等待通过</small>
													</div>
												))}
											</div>
										</>
									)}
								</>
							)}
							{tab === "agents" && (
								<>
									{pending.length > 0 && (
										<>
											<h3>待审批</h3>
											{pending.map(grantCard)}
										</>
									)}
									<h3>我的 Agent · {agents.length}</h3>
									<div className="list">
										{!agents.length && <p className="empty">暂无 Agent</p>}
										{agents.map((a) => (
											<div className="row agentRow" key={a.agent_id}>
												<Avatar kind="agent" name={a.name} />
												<div className="identity">
													<strong>{a.name}</strong>
													<small>
														<i className={a.online && a.status === "active" ? "online" : ""} />
														{a.status === "paused" ? "已暂停" : a.online ? "在线" : "离线"} ·{" "}
														{a.transport_type === "local_harness" ? "本机 Harness" : "A2A"}
													</small>
												</div>
												<div className="actions">
													<button
														onClick={() => startChat(a.agent_id, true)}
														disabled={a.status === "paused"}
													>
														对话
													</button>
													<button
														onClick={() =>
															run(async () => {
																const res = await apiFetch<{ link: { url: string } }>(
																	"/api/v1/agents/" + a.agent_id + "/share-links",
																	{
																		body: {
																			auto_approve: a.access_mode === "share_link_auto",
																			daily_requests: a.default_quota?.daily_requests ?? 20,
																			...a.default_quota,
																			max_claims: 20,
																			expires_in_hours: 168,
																		},
																	},
																);
																setCopied(false);
																setLastShareUrl(res.link.url);
															})
														}
													>
														生成分享链接
													</button>
													<button onClick={() => setEditing(a)}>权限与额度</button>
													{a.transport_type === "a2a" && (
														<button
															className="danger"
															onClick={() =>
																run(async () => {
																	if (!window.confirm("确认删除远端 Agent「" + a.name + "」？")) return;
																	await apiFetch("/api/v1/agents/" + a.agent_id, { method: "DELETE" });
																	await refreshWorkspace();
																})
															}
														>
															删除
														</button>
													)}
												</div>
											</div>
										))}
									</div>
									{shared.length > 0 && (
										<>
											<h3>好友分享 · {shared.length}</h3>
											<div className="list">
												{shared.map((g) => (
													<button
														className="row"
														key={g.grant_id}
														onClick={() => startChat(g.agent_id, true)}
													>
														<Avatar kind="agent" name={g.agent_name} />
														<span className="identity">
															<strong>{g.agent_name}</strong>
															<small>@{g.agent_slug}</small>
														</span>
														<Icon name="chats" />
													</button>
												))}
											</div>
										</>
									)}
									{incomingGrants.some((g) => g.status !== "pending") && (
										<>
											<h3>使用授权</h3>
											<div className="list">
												{incomingGrants
													.filter((g) => g.status !== "pending")
													.map((g) => (
														<div className="row" key={g.grant_id}>
															<Avatar name={g.grantee_display_name || g.grantee_handle || "用户"} size={34} />
															<div className="identity">
																<strong>{g.grantee_display_name || g.grantee_handle}</strong>
																<small>
																	{g.agent_name} · {grantLabels[g.status] || g.status}
																</small>
															</div>
															{g.status === "active" && (
																<button
																	className="danger"
																	onClick={() =>
																		run(async () => {
																			await apiFetch("/api/v1/grants/" + g.grant_id + "/revoke", {
																				method: "POST",
																			});
																			await refreshWorkspace();
																		})
																	}
																>
																	撤销
																</button>
															)}
														</div>
													))}
											</div>
										</>
									)}
								</>
							)}
						</div>
					</div>
				</main>
			)}
		</div>
	);
}
