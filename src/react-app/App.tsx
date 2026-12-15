import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, loadSession, saveSession } from "./api";

interface User {
	user_id: string;
	email?: string;
	handle: string | null;
	display_name: string | null;
}

interface Conversation {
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

interface AgentItem {
	agent_id: string;
	slug: string;
	name: string;
	description?: string | null;
	transport_type: string;
	access_mode: string;
	online: boolean;
}

interface GrantItem {
	grant_id: string;
	agent_id: string;
	agent_name: string;
	agent_slug: string;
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
	const [tab, setTab] = useState<"chats" | "friends" | "agents">("chats");
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [activeConvId, setActiveConvId] = useState<string | null>(null);
	const [messages, setMessages] = useState<Message[]>([]);
	const [draft, setDraft] = useState("");

	const [friends, setFriends] = useState<FriendItem[]>([]);
	const [incomingFriends, setIncomingFriends] = useState<FriendItem[]>([]);
	const [friendHandle, setFriendHandle] = useState("");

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
	const wsRef = useRef<WebSocket | null>(null);

	const refreshWorkspace = useCallback(async () => {
		const [cRes, fRes, aRes, gIn, gMine] = await Promise.all([
			apiFetch<{ conversations: Conversation[] }>("/api/v1/conversations"),
			apiFetch<{ friends: FriendItem[]; incoming: FriendItem[] }>("/api/v1/friends"),
			apiFetch<{ agents: AgentItem[] }>("/api/v1/agents"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/incoming"),
			apiFetch<{ grants: GrantItem[] }>("/api/v1/grants/mine"),
		]);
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
					saveSession(null);
				}
			}
			setLoading(false);
		})();
	}, [refreshWorkspace, sharedTarget]);

	// Connect ConversationDO WebSocket when switching active conversation
	useEffect(() => {
		wsRef.current?.close();
		wsRef.current = null;
		if (!activeConvId || !user) return;

		let cancelled = false;
		(async () => {
			try {
				const hist = await apiFetch<{ messages: Message[] }>(
					`/api/v1/conversations/${activeConvId}/messages`,
				);
				if (!cancelled) setMessages(hist.messages);
			} catch (err) {
				if (!cancelled) setError(err instanceof Error ? err.message : "Load failed");
			}

			const sess = loadSession();
			if (!sess || cancelled) return;
			const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
			const ws = new WebSocket(
				`${proto}//${window.location.host}/api/v1/conversations/${activeConvId}/ws?token=${encodeURIComponent(sess.accessToken)}`,
			);
			ws.onmessage = (ev) => {
				if (typeof ev.data !== "string" || ev.data === "pong") return;
				const evt = JSON.parse(ev.data) as { event: string; payload: Message };
				if (evt.event === "message.created" || evt.event === "message.updated") {
					setMessages((prev) => {
						const idx = prev.findIndex(
							(m) => m.client_msg_id === evt.payload.client_msg_id,
						);
						if (idx >= 0) {
							const copy = [...prev];
							copy[idx] = evt.payload;
							return copy;
						}
						return [...prev, evt.payload];
					});
				}
			};
			wsRef.current = ws;
		})();

		return () => {
			cancelled = true;
			wsRef.current?.close();
		};
	}, [activeConvId, user]);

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
				access_token: string;
				refresh_token: string;
			}>("/api/v1/auth/email/verify", {
				body: { email, code, platform: "web", device_name: "Web Browser" },
				auth: false,
			});
			saveSession({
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

	async function handleSendMessage() {
		if (!activeConvId || !draft.trim()) return;
		const content = draft.trim();
		setDraft("");
		try {
			await apiFetch(`/api/v1/conversations/${activeConvId}/messages`, {
				body: { client_msg_id: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, content },
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : "Send failed");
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
				const dm = await apiFetch<{ conversation_id: string }>(
					"/api/v1/conversations/agent-dm",
					{ body: { agent_id: publicAgent.agent_id } },
				);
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
		<div style={styles.shell}>
			<aside style={styles.sidebar}>
				<div style={styles.sideHeader}>
					<div>
						<strong>{user.display_name || user.handle}</strong>
						<div style={{ fontSize: 12, color: "#64748b" }}>@{user.handle}</div>
					</div>
					<button
						style={styles.smallBtn}
						onClick={async () => {
							await apiFetch("/api/v1/auth/logout", { method: "POST" }).catch(() => {});
							saveSession(null);
							setUser(null);
						}}
					>
						退出
					</button>
				</div>

				<div style={styles.tabs}>
					{(["chats", "friends", "agents"] as const).map((t) => (
						<button
							key={t}
							style={{
								...styles.tabBtn,
								fontWeight: tab === t ? 700 : 400,
								background: tab === t ? "#e2e8f0" : "transparent",
							}}
							onClick={() => setTab(t)}
						>
							{t === "chats" ? "消息" : t === "friends" ? "好友" : "Agent"}
						</button>
					))}
				</div>

				<div style={styles.sideList}>
					{tab === "chats" &&
						conversations.map((c) => {
							const peer = c.members.find((m) => m.principal_id !== user.user_id);
							const label =
								c.title || peer?.display_name || (peer?.handle ? `@${peer.handle}` : c.conversation_id);
							return (
								<div
									key={c.conversation_id}
									onClick={() => setActiveConvId(c.conversation_id)}
									style={{
										...styles.listRow,
										background: activeConvId === c.conversation_id ? "#e0f2fe" : "transparent",
									}}
								>
									<div style={{ fontWeight: 600 }}>{label}</div>
									<div style={{ fontSize: 12, color: "#64748b" }}>{c.type}</div>
								</div>
							);
						})}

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
									onClick={async () => {
										await apiFetch("/api/v1/friends/requests", {
											body: { handle: friendHandle.replace(/^@/, "") },
										});
										setFriendHandle("");
										await refreshWorkspace();
									}}
								>
									添加
								</button>
							</div>
							{incomingFriends.map((r) => (
								<div key={r.friendship_id} style={styles.listRow}>
									<span>@{r.user.handle}</span>
									<button
										style={styles.smallBtn}
										onClick={async () => {
											await apiFetch(`/api/v1/friends/requests/${r.friendship_id}/accept`, {
												method: "POST",
											});
											await refreshWorkspace();
										}}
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
										onClick={async () => {
											const dm = await apiFetch<{ conversation_id: string }>(
												"/api/v1/conversations/dm",
												{ body: { peer_user_id: f.user.user_id } },
											);
											await refreshWorkspace();
											setTab("chats");
											setActiveConvId(dm.conversation_id);
										}}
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
									onClick={async () => {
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
									}}
								>
									接入远端 A2A Agent
								</button>
							</div>

							{lastShareUrl && (
								<div style={{ fontSize: 12, background: "#f1f5f9", padding: 8, borderRadius: 8, marginBottom: 10, wordBreak: "break-all" }}>
									分享链接：{lastShareUrl}
								</div>
							)}

							{agents.map((a) => (
								<div key={a.agent_id} style={{ ...styles.listRow, flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
									<div>
										<strong>{a.name}</strong>{" "}
										<span style={{ fontSize: 11, color: a.online ? "#047857" : "#64748b" }}>
											({a.online ? "在线" : a.transport_type === "local_harness" ? "离线 · 需桌面端在线" : "离线"})
										</span>
									</div>
									<div style={{ display: "flex", gap: 6 }}>
										<button
											style={styles.smallBtn}
											onClick={async () => {
												const dm = await apiFetch<{ conversation_id: string }>(
													"/api/v1/conversations/agent-dm",
													{ body: { agent_id: a.agent_id } },
												);
												await refreshWorkspace();
												setTab("chats");
												setActiveConvId(dm.conversation_id);
											}}
										>
											对话
										</button>
										<button
											style={styles.smallBtn}
											onClick={async () => {
												const res = await apiFetch<{ link: { url: string } }>(
													`/api/v1/agents/${a.agent_id}/share-links`,
													{ body: { auto_approve: true, daily_requests: 10 } },
												);
												setLastShareUrl(res.link.url);
											}}
										>
											生成分享链接
										</button>
										{a.transport_type === "a2a" && (
											<button
												style={{ ...styles.smallBtn, color: "#dc2626" }}
												onClick={async () => {
													if (!window.confirm(`确认删除远端 Agent「${a.name}」？`)) return;
													await apiFetch(`/api/v1/agents/${a.agent_id}`, {
														method: "DELETE",
													});
													await refreshWorkspace();
												}}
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
											{g.status === "pending" && (
												<button
													style={styles.smallBtn}
													onClick={async () => {
														await apiFetch(`/api/v1/grants/${g.grant_id}/decide`, {
															body: { decision: "approve", daily_requests: 20 },
														});
														await refreshWorkspace();
													}}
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
													onClick={async () => {
														const dm = await apiFetch<{ conversation_id: string }>(
															"/api/v1/conversations/agent-dm",
															{ body: { agent_id: g.agent_id } },
														);
														await refreshWorkspace();
														setTab("chats");
														setActiveConvId(dm.conversation_id);
													}}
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
					<div style={{ padding: 14, background: "#eff6ff", borderBottom: "1px solid #bfdbfe", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
						<div>
							<strong>分享 Agent：{publicAgent.name}</strong>（@{publicAgent.slug}）
						</div>
						<button style={styles.smallBtn} onClick={handleClaimPublicAgent}>
							领取 / 申请使用
						</button>
					</div>
				)}
				{error && (
					<div style={{ padding: 10, background: "#fef2f2", color: "#b91c1c", fontSize: 13 }}>
						{error}
					</div>
				)}
				{activeConv ? (
					<>
						<header style={styles.chatHeader}>
							<strong>{activeConv.title || activeConv.conversation_id}</strong>
						</header>
						<div style={styles.msgList}>
							{messages.map((m) => {
								const isMe = m.sender_id === user.user_id;
								const meta = m.metadata_json
									? (JSON.parse(m.metadata_json) as Record<string, unknown>)
									: null;
								return (
									<div
										key={m.client_msg_id || m.message_id}
										style={{
											alignSelf: isMe ? "flex-end" : "flex-start",
											maxWidth: "70%",
											background: m.type === "task_card" ? "#f8fafc" : isMe ? "#0f172a" : "#f1f5f9",
											color: m.type === "task_card" ? "#0f172a" : isMe ? "#fff" : "#0f172a",
											border: m.type === "task_card" ? "1px solid #cbd5e1" : "none",
											padding: "10px 14px",
											borderRadius: 12,
											whiteSpace: "pre-wrap",
										}}
									>
										{m.type === "task_card" && meta && (
											<div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4, color: "#1d4ed8" }}>
												异步任务 · {String(meta.status ?? "").toUpperCase()}
											</div>
										)}
										<div>{m.content}</div>
										{m.type === "task_card" && meta?.status === "input-required" && (
											<div style={{ marginTop: 8, display: "flex", gap: 6 }}>
												<button
													style={styles.smallBtn}
													onClick={() =>
														apiFetch(`/api/v1/tasks/${String(meta.task_id)}/resume`, {
															body: { approved: true },
														})
													}
												>
													批准继续
												</button>
											</div>
										)}
									</div>
								);
							})}
						</div>
						<div style={styles.composer}>
							<input
								style={{ ...styles.input, marginBottom: 0, flex: 1 }}
								placeholder="输入消息（按 Enter 发送）"
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") handleSendMessage();
								}}
							/>
							<button style={styles.primaryBtn} onClick={handleSendMessage}>
								发送
							</button>
						</div>
					</>
				) : (
					<div style={{ margin: "auto", color: "#64748b" }}>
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
		background: "#0f172a",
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
