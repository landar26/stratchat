import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
	updated_at: number;
	latest_seq: number;
	last_read_seq: number;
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
		<div className="scrim">
			<form
				className="modal permissions"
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
				<h3>使用权限与额度</h3>
				<p>{agent.name}</p>
				<select name="mode" defaultValue={agent.access_mode} aria-label="使用权限">
					<option value="private">仅自己</option>
					<option value="friends_auto">好友可用</option>
					<option value="approval_required">逐人审批</option>
					<option value="share_link_auto">凭有效链接可用</option>
				</select>
				<p className="hint">默认额度适用于新申请。选填项留空表示不限制。</p>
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
				{error && <p role="alert">{error}</p>}
				<div className="actions">
					<button type="button" disabled={saving} onClick={close}>
						取消
					</button>
					<button disabled={saving} style={styles.primaryBtn}>
						保存
					</button>
				</div>
			</form>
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
	const [tab, setTab] = useState<"chats" | "friends" | "agents" | "tasks">(
		friendInvite ? "friends" : "chats",
	);
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [activeConvId, setActiveConvId] = useState<string | null>(null);
	const [messages, setMessages] = useState<Message[]>([]);
	const [draft, setDraft] = useState("");
	const [uploading, setUploading] = useState(false);
	const picker = useRef<HTMLInputElement>(null);

	const [friends, setFriends] = useState<FriendItem[]>([]);
	const [incomingFriends, setIncomingFriends] = useState<FriendItem[]>([]);
	const [friendHandle, setFriendHandle] = useState(friendInvite ?? "");

	const [editing, setEditing] = useState<AgentItem | null>(null);
	const [agents, setAgents] = useState<AgentItem[]>([]);
	const [incomingGrants, setIncomingGrants] = useState<GrantItem[]>([]);
	const [myGrants, setMyGrants] = useState<GrantItem[]>([]);
	const [newAgentSlug, setNewAgentSlug] = useState("");
	const [newAgentName, setNewAgentName] = useState("");
	const [newAgentUrl, setNewAgentUrl] = useState("");
	const [lastShareUrl, setLastShareUrl] = useState<string | null>(null);

	// Public /web/a/:slug preview
	const sharedTarget = useMemo(() => parseWebAgentLink(), []);
	const [publicAgent, setPublicAgent] = useState<PublicAgentPreview | null>(null);
	const [search, setSearch] = useState("");
	const [group, setGroup] = useState(false);
	const [tasks, setTasks] = useState<TaskInfo[]>([]);
	const [task, setTask] = useState<TaskInfo | null>(null);
	const [input, setInput] = useState("");
	const end = useRef<HTMLDivElement>(null);
	const active = useRef(activeConvId);
	active.current = activeConvId;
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
			apiFetch<{ friends: FriendItem[]; incoming: FriendItem[] }>("/api/v1/friends"),
			apiFetch<{ agents: AgentItem[] }>("/api/v1/agents"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/incoming"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/mine"),
			apiFetch<{ tasks: TaskInfo[] }>("/api/v1/tasks"),
		]);
		setTasks(tRes.tasks);
		setConversations(cRes.conversations);
		setFriends(fRes.friends);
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
		setMessages((current) => [
			...items,
			...current.filter((m) => m.conversation_id === id && m.seq > since),
		]);
		if (since && !document.hidden)
			await apiFetch(`/api/v1/conversations/${id}/read`, { body: { last_read_seq: since } });
	}, []);
	useEffect(() => {
		setMessages([]);
		setDraft("");
		if (activeConvId && user) void history(activeConvId).catch(report);
	}, [activeConvId, user, history]);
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
								[...prev.filter((m) => m.message_id !== msg.message_id), msg].sort(
									(a, b) => a.seq - b.seq,
								),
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
			await sendMessage(content);
		} catch (err) {
			if (active.current === activeConvId) setDraft((prev) => prev || content);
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
				setActiveConvId(dm.conversation_id);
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
			<main style={styles.authWrap}>
				{publicAgent && (
					<div style={styles.previewBanner}>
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
				<div style={styles.authCard}>
					<img src="/favicon-192.png" alt="" width="52" />
					<h1 style={{ margin: "0 0 6px" }}>StratChat</h1>
					<p style={{ margin: "0 0 20px", color: "#64748b", fontSize: 14 }}>
						真人好友 · 分享个人 Agent · 连接任意 A2A Agent
					</p>
					<input
						style={styles.input}
						placeholder="输入邮箱地址"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
					{otpSent ? (
						<>
							<input
								style={styles.input}
								placeholder="6 位邮箱验证码"
								value={code}
								onChange={(e) => setCode(e.target.value)}
							/>
							{devCode && (
								<div style={{ fontSize: 12, color: "#0f766e", marginBottom: 10 }}>
									开发模式验证码：<strong>{devCode}</strong>
								</div>
							)}
							<button style={styles.primaryBtn} onClick={handleVerifyOtp}>
								登录
							</button>
						</>
					) : (
						<button style={styles.primaryBtn} onClick={handleSendOtp}>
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
			<main style={styles.authWrap}>
				<div style={styles.authCard}>
					<h2>设置用户名 / ID</h2>
					<input
						style={styles.input}
						placeholder="用户名 / ID（如 ryan）"
						value={handleInput}
						onChange={(e) => setHandleInput(e.target.value)}
					/>
					<input
						style={styles.input}
						placeholder="显示昵称"
						value={displayNameInput}
						onChange={(e) => setDisplayNameInput(e.target.value)}
					/>
					<button style={styles.primaryBtn} onClick={handleSaveProfile}>
						完成进入
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	const activeConv = conversations.find((c) => c.conversation_id === activeConvId);

	return (
		<div className={"workspace" + (activeConv || publicAgent ? " selected" : "")} style={styles.shell}>
			{error && (
				<button className="error" onClick={() => setError(null)}>
					{error} ×
				</button>
			)}
			{group && (
				<div className="scrim">
					<form
						className="modal"
						onSubmit={(event) => {
							event.preventDefault();
							const form = new FormData(event.currentTarget);
							run(async () => {
								const c = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/groups", {
									body: { title: form.get("name"), member_user_ids: form.getAll("members") },
								});
								await refreshWorkspace();
								setActiveConvId(c.conversation_id);
								setGroup(false);
							});
						}}
					>
						<h2>发起群聊</h2>
						<input required name="name" placeholder="群聊名称" style={styles.input} />
						{friends.map((f) => (
							<label key={f.friendship_id}>
								<input type="checkbox" name="members" value={f.user.user_id} />
								{f.user.display_name || f.user.handle}
							</label>
						))}
						<div className="actions">
							<button type="button" onClick={() => setGroup(false)}>
								取消
							</button>
							<button style={styles.primaryBtn}>创建</button>
						</div>
					</form>
				</div>
			)}
			{task && (
				<div className="scrim">
					<article className="modal">
						<button style={{ ...styles.smallBtn, float: "right" }} onClick={() => setTask(null)}>
							关闭
						</button>
						<b>
							{taskLabels[task.status]} · {task.agent_name}
						</b>
						<h3>{task.title}</h3>
						<Report
							text={task.input_prompt || task.error_message || task.result_summary || task.progress_text}
						/>
						{task.artifacts?.map((a, i) => (
							<div key={i}>
								<b>{a.name}</b>
								{a.parts?.map((part, index) =>
									part.file?.uri?.startsWith("r2://") ? (
										<button
											key={index}
											className="card-action"
											onClick={() =>
												run(() =>
													download(part.file!.uri!.slice(5), part.file!.name || a.name || "文件"),
												)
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
											style={styles.input}
											placeholder="补充信息"
											value={input}
											onChange={(e) => setInput(e.target.value)}
										/>
									)}
									<button
										style={styles.primaryBtn}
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
						<div className="actions">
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
										setTab("chats");
										setActiveConvId(task.conversation_id);
										setTask(null);
									}}
								>
									打开会话
								</button>
							)}
						</div>
					</article>
				</div>
			)}
			{editing && (
				<Permissions
					agent={editing}
					close={() => setEditing(null)}
					submit={async (body) => {
						await apiFetch(`/api/v1/agents/${editing.agent_id}`, { method: "PATCH", body });
						await refreshWorkspace();
					}}
				/>
			)}
			<aside style={styles.sidebar}>
				<div style={styles.sideHeader}>
					<div>
						<strong>{user.display_name || user.handle}</strong>
						<div style={{ fontSize: 12, color: "#64748b" }}>@{user.handle}</div>
					</div>
					<button
						style={styles.smallBtn}
						onClick={() =>
							run(async () => {
								await apiFetch("/api/v1/auth/logout", { method: "POST" }).catch(() => {});
								saveSession(null);
								setUser(null);
								setActiveConvId(null);
								setMessages([]);
								setTask(null);
								setLastShareUrl(null);
								setCode("");
								setOtpSent(false);
							})
						}
					>
						退出
					</button>
				</div>

				<div style={styles.tabs}>
					{(["chats", "friends", "agents", "tasks"] as const).map((t) => (
						<button
							key={t}
							style={{
								...styles.tabBtn,
								fontWeight: tab === t ? 700 : 400,
								background: tab === t ? "#e2e8f0" : "transparent",
							}}
							onClick={() => setTab(t)}
						>
							{t === "chats" ? "消息" : t === "friends" ? "联系人" : t === "tasks" ? "任务" : "Agents"}
						</button>
					))}
				</div>

				<div style={styles.sideList}>
					{tab === "tasks" &&
						tasks.map((t) => (
							<button key={t.task_id} className="chatRow" onClick={() => run(() => openTask(t.task_id))}>
								<div>
									<strong>{t.title}</strong>
									<small>
										{t.agent_name} · {taskLabels[t.status]}
									</small>
								</div>
							</button>
						))}
					{tab === "tasks" && !tasks.length && <p className="hint">暂无任务</p>}
					{tab === "chats" && (
						<>
							<div className="search">
								<input
									placeholder="搜索联系人、群聊或 Agent"
									value={search}
									onChange={(e) => setSearch(e.target.value)}
								/>
								<button aria-label="发起群聊" title="发起群聊" onClick={() => setGroup(true)}>
									＋
								</button>
							</div>
							{!search && incomingGrants.filter((g) => g.status === "pending").map(grantCard)}
							{conversations
								.filter((c) => chatTitle(c, user.user_id).toLowerCase().includes(search.toLowerCase()))
								.map((c) => {
									const label = chatTitle(c, user.user_id);
									return (
										<button
											className={"chatRow" + (activeConvId === c.conversation_id ? " current" : "")}
											key={c.conversation_id}
											onClick={() => setActiveConvId(c.conversation_id)}
										>
											<span className={"avatar " + c.type}>
												{c.type === "dm_agent" ? "✦" : label[0]}
											</span>
											<div>
												<strong>{label}</strong>
												<small>{c.last_preview || "暂无消息"}</small>
											</div>
											<time>
												{new Date(c.updated_at).toLocaleTimeString("zh-CN", {
													hour: "2-digit",
													minute: "2-digit",
												})}
												{c.unread_count > 0 && <b>{c.unread_count}</b>}
											</time>
										</button>
									);
								})}
							{!conversations.length && <p className="hint">从联系人或 Agents 发起对话</p>}
						</>
					)}

					{tab === "friends" && (
						<div style={{ padding: 12 }}>
							<div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
								<input
									style={{ ...styles.input, marginBottom: 0 }}
									placeholder="输入好友用户名 / ID"
									value={friendHandle}
									onChange={(e) => setFriendHandle(e.target.value)}
								/>
								<button
									style={styles.smallBtn}
									onClick={() =>
										run(async () => {
											await apiFetch("/api/v1/friends/requests", {
												body: { handle: friendHandle.replace(/^@/, "") },
											});
											setFriendHandle("");
											await refreshWorkspace();
										})
									}
								>
									添加
								</button>
							</div>
							{incomingFriends.map((r) => (
								<div key={r.friendship_id} style={styles.listRow}>
									<span>@{r.user.handle}</span>
									<button
										style={styles.smallBtn}
										onClick={() =>
											run(async () => {
												await apiFetch(`/api/v1/friends/requests/${r.friendship_id}/accept`, {
													method: "POST",
												});
												await refreshWorkspace();
											})
										}
									>
										同意
									</button>
								</div>
							))}
							{friends.map((f) => (
								<div key={f.friendship_id} style={styles.listRow}>
									<div>
										<strong>{f.user.display_name || f.user.handle}</strong>
										<div style={{ fontSize: 12, color: "#64748b" }}>@{f.user.handle}</div>
									</div>
									<button
										style={styles.smallBtn}
										onClick={() =>
											run(async () => {
												const dm = await apiFetch<{ conversation_id: string }>(
													"/api/v1/conversations/dm",
													{ body: { peer_user_id: f.user.user_id } },
												);
												await refreshWorkspace();
												setTab("chats");
												setActiveConvId(dm.conversation_id);
											})
										}
									>
										私聊
									</button>
								</div>
							))}
						</div>
					)}

					{tab === "agents" && (
						<div style={{ padding: 12 }}>
							<div style={{ marginBottom: 14, paddingBottom: 12, borderBottom: "1px solid #e2e8f0" }}>
								<div style={{ fontSize: 12, color: "#475569", marginBottom: 8 }}>
									接入远端 A2A Agent（本机 Harness 请在桌面端自动检测并接入）
								</div>
								<input
									style={styles.input}
									placeholder="唯一标识 ID (如 my_agent)"
									value={newAgentSlug}
									onChange={(e) => setNewAgentSlug(e.target.value)}
								/>
								<input
									style={styles.input}
									placeholder="Agent 名称"
									value={newAgentName}
									onChange={(e) => setNewAgentName(e.target.value)}
								/>
								<input
									style={styles.input}
									placeholder="远端 A2A 地址 (https://agent.example.com)"
									value={newAgentUrl}
									onChange={(e) => setNewAgentUrl(e.target.value)}
								/>
								<button
									style={styles.primaryBtn}
									onClick={() =>
										run(async () => {
											await apiFetch("/api/v1/agents", {
												body: {
													slug: newAgentSlug,
													name: newAgentName,
													transport_type: "a2a",
													a2a_endpoint_url: newAgentUrl,
												},
											});
											setNewAgentSlug("");
											setNewAgentName("");
											setNewAgentUrl("");
											await refreshWorkspace();
										})
									}
								>
									接入远端 A2A Agent
								</button>
							</div>

							{lastShareUrl && (
								<div
									style={{
										fontSize: 12,
										background: "#f1f5f9",
										padding: 8,
										borderRadius: 8,
										marginBottom: 10,
										wordBreak: "break-all",
									}}
								>
									分享链接：{lastShareUrl}
								</div>
							)}

							{agents.map((a) => (
								<div
									key={a.agent_id}
									style={{
										...styles.listRow,
										flexDirection: "column",
										alignItems: "flex-start",
										gap: 6,
									}}
								>
									<div>
										<strong>{a.name}</strong>{" "}
										<span style={{ fontSize: 11, color: a.online ? "#047857" : "#64748b" }}>
											(
											{a.online
												? "在线"
												: a.transport_type === "local_harness"
													? "离线 · 需桌面端在线"
													: "离线"}
											)
										</span>
									</div>
									<div style={{ display: "flex", gap: 6 }}>
										<button
											style={styles.smallBtn}
											onClick={() =>
												run(async () => {
													const dm = await apiFetch<{ conversation_id: string }>(
														"/api/v1/conversations/agent-dm",
														{ body: { agent_id: a.agent_id } },
													);
													await refreshWorkspace();
													setTab("chats");
													setActiveConvId(dm.conversation_id);
												})
											}
										>
											对话
										</button>
										<button
											style={styles.smallBtn}
											onClick={() =>
												run(async () => {
													const res = await apiFetch<{ link: { url: string } }>(
														`/api/v1/agents/${a.agent_id}/share-links`,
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
													setLastShareUrl(res.link.url);
												})
											}
										>
											生成分享链接
										</button>
										<button style={styles.smallBtn} onClick={() => setEditing(a)}>
											权限与额度
										</button>
										{a.transport_type === "a2a" && (
											<button
												style={{ ...styles.smallBtn, color: "#dc2626" }}
												onClick={() =>
													run(async () => {
														if (!window.confirm(`确认删除远端 Agent「${a.name}」？`)) return;
														await apiFetch(`/api/v1/agents/${a.agent_id}`, {
															method: "DELETE",
														});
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

							{incomingGrants.length > 0 && (
								<div style={{ marginTop: 12 }}>
									<div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>使用授权审批</div>
									{incomingGrants.map((g) => (
										<div key={g.grant_id} style={styles.listRow}>
											<div style={{ fontSize: 12 }}>
												@{g.grantee_handle || "user"} → {g.agent_name} ({g.status})
											</div>
											{g.status === "active" && (
												<button
													style={styles.smallBtn}
													onClick={() =>
														run(async () => {
															await apiFetch(`/api/v1/grants/${g.grant_id}/revoke`, { method: "POST" });
															await refreshWorkspace();
														})
													}
												>
													撤销
												</button>
											)}
											{g.status === "pending" && (
												<button
													style={styles.smallBtn}
													onClick={() =>
														run(async () => {
															await apiFetch(`/api/v1/grants/${g.grant_id}/decide`, {
																body: { decision: "approve" },
															});
															await refreshWorkspace();
														})
													}
												>
													批准
												</button>
											)}
										</div>
									))}
								</div>
							)}

							{myGrants.filter((g) => g.status === "active").length > 0 && (
								<div style={{ marginTop: 12 }}>
									<div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>已获授权的 Agent</div>
									{myGrants
										.filter((g) => g.status === "active")
										.map((g) => (
											<div key={g.grant_id} style={styles.listRow}>
												<span style={{ fontSize: 13 }}>{g.agent_name}</span>
												<button
													style={styles.smallBtn}
													onClick={() =>
														run(async () => {
															const dm = await apiFetch<{ conversation_id: string }>(
																"/api/v1/conversations/agent-dm",
																{ body: { agent_id: g.agent_id } },
															);
															await refreshWorkspace();
															setTab("chats");
															setActiveConvId(dm.conversation_id);
														})
													}
												>
													对话
												</button>
											</div>
										))}
								</div>
							)}
						</div>
					)}
				</div>
			</aside>

			<section style={styles.main}>
				{publicAgent && (
					<div
						style={{
							padding: 14,
							background: "#eff6ff",
							borderBottom: "1px solid #bfdbfe",
							display: "flex",
							justifyContent: "space-between",
							alignItems: "center",
						}}
					>
						<div>
							<strong>分享 Agent：{publicAgent.name}</strong>（@{publicAgent.slug}）
						</div>
						<button style={styles.smallBtn} onClick={handleClaimPublicAgent}>
							领取 / 申请使用
						</button>
					</div>
				)}
				{activeConv ? (
					<>
						<header style={styles.chatHeader}>
							<button
								className="back"
								onClick={() => {
									setActiveConvId(null);
									setPublicAgent(null);
								}}
							>
								‹ 消息
							</button>
							<strong>{chatTitle(activeConv, user.user_id)}</strong>
							{activeConv.type === "dm_agent" && (
								<button
									style={styles.smallBtn}
									onClick={() =>
										run(async () => {
											const agent_id = activeConv.members.find(
												(m) => m.principal_type === "agent",
											)?.principal_id;
											const c = await apiFetch<{ conversation_id: string }>(
												"/api/v1/conversations/agent-dm",
												{ body: { agent_id, new_thread: true } },
											);
											await refreshWorkspace();
											setActiveConvId(c.conversation_id);
										})
									}
								>
									新建对话
								</button>
							)}
							{activeConv.type === "group" && (
								<select
									aria-label="邀请 Agent"
									value=""
									onChange={(e) => {
										const agent_id = e.target.value;
										if (agent_id)
											run(async () => {
												await apiFetch(`/api/v1/conversations/${activeConvId}/agents`, {
													body: { agent_id },
												});
												await refreshWorkspace();
											});
									}}
								>
									<option value="">添加 Agent</option>
									{[
										...agents,
										...myGrants
											.filter((g) => g.allow_group_invite && g.status === "active")
											.map((g) => ({ agent_id: g.agent_id, name: g.agent_name })),
									]
										.filter((a) => !activeConv.members.some((m) => m.principal_id === a.agent_id))
										.map((a) => (
											<option key={a.agent_id} value={a.agent_id}>
												{a.name}
											</option>
										))}
								</select>
							)}
						</header>
						<div style={styles.msgList}>
							{messages
								.filter((m) => m.conversation_id === activeConvId)
								.map((m) => {
									const isMe = m.sender_id === user.user_id;
									const meta = metaOf(m);
									const sender = activeConv.members.find((p) => p.principal_id === m.sender_id);
									return (
										<div
											key={m.client_msg_id || m.message_id}
											style={{
												alignSelf: isMe ? "flex-end" : "flex-start",
												maxWidth: "70%",
												background: m.type === "task_card" ? "#f8fafc" : isMe ? "#2465fa" : "#f1f5f9",
												color: m.type === "task_card" ? "#0f172a" : isMe ? "#fff" : "#0f172a",
												border: m.type === "task_card" ? "1px solid #cbd5e1" : "none",
												padding: "10px 14px",
												borderRadius: 12,
												whiteSpace: "pre-wrap",
											}}
										>
											{!isMe && (
												<small>
													{sender?.display_name || sender?.handle} ·{" "}
													{new Date(m.created_at).toLocaleTimeString()}
												</small>
											)}
											{m.type === "task_card" && <h4>{taskLabels[String(meta.status)]}</h4>}
											{m.type === "media" && typeof meta.key === "string" ? (
												<button
													className="card-action"
													onClick={() =>
														run(() => download(String(meta.key), String(meta.name || m.content)))
													}
												>
													↓ {m.content} · {Math.ceil(Number(meta.size) / 1024)} KB
												</button>
											) : m.type === "markdown" ? (
												<Report text={m.content} />
											) : (
												<div>{m.content}</div>
											)}
											{m.type === "task_card" && (
												<button
													className="card-action"
													onClick={() => run(() => openTask(String(meta.task_id)))}
												>
													查看任务详情
												</button>
											)}
											{m.type === "agent_card" && (
												<button
													className="card-action"
													onClick={() => {
														if (typeof meta.share_url !== "string") return;
														const url = new URL(meta.share_url, location.origin);
														if (url.origin === location.origin && url.pathname.startsWith("/a/"))
															location.assign("/web" + url.pathname + url.search);
													}}
												>
													查看 Agent 名片
												</button>
											)}
										</div>
									);
								})}
							{activeConv.type === "dm_human" &&
								incomingGrants
									.filter(
										(g) =>
											g.status === "pending" &&
											activeConv.members.some((m) => m.principal_id === g.grantee_user_id),
									)
									.map(grantCard)}
							<div ref={end} />
						</div>
						{activeConv.type === "group" && (
							<div className="mentions">
								{activeConv.members
									.filter((m) => m.principal_type === "agent")
									.map((m) => (
										<button
											key={m.principal_id}
											onClick={() => setDraft((prev) => prev + "@" + m.handle + " ")}
										>
											@{m.display_name}
										</button>
									))}
							</div>
						)}
						<div style={styles.composer}>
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
							<button
								className="attach"
								title="发送文件"
								aria-label="发送文件"
								disabled={uploading}
								onClick={() => picker.current?.click()}
							>
								{uploading ? "…" : "＋"}
							</button>
							<input
								style={{ ...styles.input, marginBottom: 0, flex: 1 }}
								placeholder="输入消息（按 Enter 发送）"
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !e.nativeEvent.isComposing) handleSendMessage();
								}}
							/>
							<button style={styles.primaryBtn} onClick={handleSendMessage}>
								发送
							</button>
						</div>
					</>
				) : (
					<div style={{ margin: "auto", color: "#64748b" }}>
						{publicAgent && (
							<button
								onClick={() => {
									setPublicAgent(null);
									window.history.replaceState({}, "", "/");
								}}
							>
								返回消息
							</button>
						)}
						在左侧选择会话、添加好友或接入你的 Agent
					</div>
				)}
			</section>
		</div>
	);
}

const styles: Record<string, React.CSSProperties> = {
	authWrap: {
		minHeight: "100vh",
		display: "flex",
		flexDirection: "column",
		alignItems: "center",
		justifyContent: "center",
		background: "#f8fafc",
		fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif",
		padding: 16,
	},
	previewBanner: {
		width: "100%",
		maxWidth: 380,
		background: "#fff",
		borderRadius: 14,
		padding: 16,
		marginBottom: 14,
		border: "1px solid #e2e8f0",
	},
	authCard: {
		width: "100%",
		maxWidth: 380,
		background: "#fff",
		borderRadius: 16,
		padding: 28,
		boxShadow: "0 10px 30px rgba(15,23,42,.08)",
	},
	shell: {
		display: "flex",
		height: "100vh",
		fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif",
		color: "#0f172a",
	},
	sidebar: {
		width: 300,
		borderRight: "1px solid #e2e8f0",
		display: "flex",
		flexDirection: "column",
		background: "#fff",
	},
	sideHeader: {
		padding: 14,
		borderBottom: "1px solid #e2e8f0",
		display: "flex",
		justifyContent: "space-between",
		alignItems: "center",
	},
	tabs: { display: "flex", padding: 8, gap: 6, borderBottom: "1px solid #e2e8f0" },
	tabBtn: { flex: 1, padding: "6px 0", border: "none", borderRadius: 8, cursor: "pointer" },
	sideList: { flex: 1, overflowY: "auto" },
	listRow: {
		padding: "10px 12px",
		borderBottom: "1px solid #f1f5f9",
		display: "flex",
		justifyContent: "space-between",
		alignItems: "center",
		cursor: "pointer",
	},
	main: { flex: 1, display: "flex", flexDirection: "column", background: "#fff" },
	chatHeader: { padding: 14, borderBottom: "1px solid #e2e8f0" },
	msgList: {
		flex: 1,
		overflowY: "auto",
		padding: 16,
		display: "flex",
		flexDirection: "column",
		gap: 10,
	},
	composer: { display: "flex", gap: 8, padding: 12, borderTop: "1px solid #e2e8f0" },
	input: {
		width: "100%",
		boxSizing: "border-box",
		padding: "9px 12px",
		borderRadius: 10,
		border: "1px solid #cbd5e1",
		marginBottom: 10,
		fontSize: 14,
	},
	primaryBtn: {
		padding: "9px 16px",
		borderRadius: 10,
		border: "none",
		background: "#2465fa",
		color: "#fff",
		fontWeight: 600,
		cursor: "pointer",
	},
	smallBtn: {
		padding: "5px 10px",
		borderRadius: 8,
		border: "1px solid #cbd5e1",
		background: "#fff",
		cursor: "pointer",
		fontSize: 12,
	},
};
