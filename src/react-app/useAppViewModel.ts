import { useOtpCooldown } from "./useOtpCooldown";
import { useFriendsViewModel } from "./useFriendsViewModel";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { t, useLanguage, locale, failure } from "./i18n";
import { apiFetch, RateLimitError, loadSession, saveSession } from "./api";
import { chatTitle, type User, type Conversation, type FriendItem, type Message } from "./models";
import { initialRoute, navigate } from "./router";

const friendInvite =
	location.pathname === "/web/u/invite" ? new URLSearchParams(location.hash.slice(1)).get("email") : null;

export function useAppViewModel() {
	const language = useLanguage();
	const [user, setUser] = useState<User | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	// Login & onboarding state
	const [email, updateEmail] = useState("");
	const { remaining, cooling, startCooldown } = useOtpCooldown(email);
	const [otpSending, setOtpSending] = useState(false);
	const sending = useRef(false);
	const [otpSent, setOtpSent] = useState(false);
	function setEmail(value: string) {
		if (sending.current) return;
		updateEmail(value);
		if (value.trim().toLowerCase() !== email.trim().toLowerCase()) {
			setError(null);
			setCode("");
			setDevCode(null);
			setOtpSent(false);
		}
	}
	useEffect(() => {
		if (remaining > 0) setOtpSent(true);
	}, [email, remaining]);
	const [code, setCode] = useState("");
	const [devCode, setDevCode] = useState<string | null>(null);
	const [displayNameInput, setDisplayNameInput] = useState("");

	// Main workspace state
	const [{ tab, activeConvId, group }, route] = useReducer(navigate, friendInvite, initialRoute);
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [messages, setMessages] = useState<Message[]>([]);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const draft = activeConvId ? drafts[activeConvId] || "" : "";
	const setDraft = (value: string) => {
		if (activeConvId) setDrafts((prev) => ({ ...prev, [activeConvId]: value }));
	};
	const [reply, setReply] = useState<Message | null>(null);

	const [removal, setRemoval] = useState<Conversation | null>(null);
	const [removing, setRemoving] = useState(false);

	const [outgoing, setOutgoing] = useState<FriendItem[]>([]);
	const [uploading, setUploading] = useState(false);

	const [friends, setFriends] = useState<FriendItem[]>([]);
	const [incomingFriends, setIncomingFriends] = useState<FriendItem[]>([]);

	const [search, setSearch] = useState("");

	const active = useRef(activeConvId);
	const visibleId = tab === "chats" ? activeConvId : null;
	active.current = visibleId;
	useEffect(() => {
		setError(null);
	}, [group, tab]);
	const report = (e: unknown) =>
		setError(
			e instanceof TypeError ? failure("network_error") : e instanceof Error ? e.message : failure(null),
		);
	const run = (action: () => Promise<unknown>) => {
		setError(null);
		void action().catch(report);
	};
	const refreshWorkspace = useCallback(async () => {
		const [cRes, fRes] = await Promise.all([
			apiFetch<{ conversations: Conversation[] }>("/api/v1/conversations"),
			apiFetch<{
				friends: FriendItem[];
				incoming: FriendItem[];
				outgoing: FriendItem[];
			}>("/api/v1/friends"),
		]);
		setConversations(cRes.conversations);
		route({
			type: "hidden",
			ids: cRes.conversations.filter((c) => c.is_hidden).map((c) => c.conversation_id),
		});
		setFriends(fRes.friends);
		setOutgoing(fRes.outgoing);
		setIncomingFriends(fRes.incoming);
	}, []);

	useEffect(() => {
		(async () => {
			if (loadSession()) {
				try {
					const me = await apiFetch<{ user: User }>("/api/v1/auth/me");
					setUser(me.user);
					if (me.user.display_name) {
						await refreshWorkspace();
					}
				} catch {
					if (!loadSession()) setUser(null);
				}
			}
			setLoading(false);
		})();
	}, [refreshWorkspace]);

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
			await apiFetch(`/api/v1/conversations/${id}/read`, {
				body: { last_read_seq: since },
			});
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
		if (!user?.display_name) return;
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
					if (event === "message.created") {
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
					route({ type: "reset" });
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
	async function handleSendOtp() {
		if (sending.current || cooling() || !email.trim()) return;
		sending.current = true;
		setOtpSending(true);
		setError(null);
		try {
			const res = await apiFetch<{ dev_code?: string; cooldown_seconds?: number }>("/api/v1/auth/email/send", {
				body: { email: email.trim(), language: locale() },
				auth: false,
			});
			startCooldown(res.cooldown_seconds ?? 60);
			setOtpSent(true);
			setDevCode(res.dev_code ?? null);
		} catch (err) {
			if (err instanceof RateLimitError) startCooldown(err.seconds);
			report(err);
		} finally {
			sending.current = false;
			setOtpSending(false);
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
			if (res.user.display_name) {
				await refreshWorkspace();
			}
		} catch (err) {
			report(err);
		}
	}

	async function handleSaveProfile() {
		setError(null);
		try {
			const res = await apiFetch<{ user: User }>("/api/v1/auth/profile", {
				method: "PATCH",
				body: {
					display_name: displayNameInput.trim(),
				},
			});
			setUser(res.user);
			await refreshWorkspace();
		} catch (err) {
			report(err);
		}
	}

	async function download(key: string, name: string) {
		const { url } = await apiFetch<{ url: string }>("/api/v1/media/download", {
			body: { key },
		});
		const response = await fetch(url, { credentials: "omit" });
		if (!response.ok) throw new Error(t("文件下载失败，请重试"));
		const link = document.createElement("a");
		link.href = URL.createObjectURL(await response.blob());
		link.download = name;
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 30000);
	}

	async function upload(file: File) {
		if (!activeConvId || uploading) return;
		if (!file.size || file.size > 50 * 1024 * 1024) throw new Error(t("请选择不超过 50 MB 的非空文件"));
		setUploading(true);
		try {
			const { size, name } = file;
			const { url, key } = await apiFetch<{ url: string; key: string }>("/api/v1/media/upload", {
				body: { conversation_id: activeConvId, size, name },
			});
			const put = await fetch(url, {
				method: "PUT",
				body: file,
				credentials: "omit",
			});
			if (!put.ok) throw new Error(t("文件上传失败，请重试"));
			if (loadSession()?.userId === user?.user_id)
				await sendMessage(name, {
					type: "media",
					metadata_json: JSON.stringify({ key, size, name }),
				});
		} finally {
			setUploading(false);
		}
	}

	async function sendMessage(content: string, extra: Record<string, string> = {}) {
		const sent = await apiFetch<{ message: Message }>(`/api/v1/conversations/${activeConvId}/messages`, {
			body: {
				client_msg_id: `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
				content,
				...extra,
			},
		});
		if (active.current === activeConvId)
			setMessages((prev) =>
				prev.some((m) => m.message_id === sent.message.message_id)
					? prev
					: [...prev, sent.message].sort((a, b) => a.seq - b.seq),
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
			setDrafts((prev) => ({
				...prev,
				[activeConvId]: prev[activeConvId] || content,
			}));
			if (active.current === activeConvId) setReply((prev) => prev ?? reply);
			report(err);
		}
	}

	const contacts = useFriendsViewModel(friendInvite, run, refreshWorkspace);
	if (loading) return { page: "loading" } as const;
	if (!user)
		return {
			page: "login",
			email,
			setEmail,
			code,
			setCode,
			otpSent,
			otpSending,
			remaining,
			devCode,
			error,
			handleSendOtp,
			handleVerifyOtp,
		} as const;
	if (!user.display_name)
		return {
			page: "profile",
			user,
			displayNameInput,
			setDisplayNameInput,
			handleSaveProfile,
			error,
		} as const;

	const activeConv =
		tab === "chats" ? conversations.find((c) => c.conversation_id === activeConvId) : undefined;
	const name = user.display_name;
	const tabs = [
		["chats", t("消息"), conversations.reduce((sum, c) => sum + c.unread_count, 0)],
		["friends", t("联系人"), incomingFriends.length],
		["settings", t("设置"), 0],
	] as const;
	const query = search.trim().toLowerCase();
	const friendEmails = new Map(friends.map(({ user }) => [user.user_id, user.email?.toLowerCase()]));
	const results = conversations.filter((c) =>
		!query
			? !c.is_hidden
			: chatTitle(c, user.user_id).toLowerCase().includes(query) ||
				c.members.some(
					(m) =>
						m.principal_id !== user.user_id &&
						(m.display_name?.toLowerCase().includes(query) ||
							friendEmails.get(m.principal_id)?.includes(query)),
				),
	);
	const directPeers = new Set(
		conversations.filter((c) => c.type !== "group").flatMap((c) => c.members.map((m) => m.principal_id)),
	);
	const matches = query
		? [
				...friends.map((f) => ({
					id: f.user.user_id,
					label: f.user.display_name || f.user.email || t("好友"),
					email: f.user.email,
					avatar: f.user.avatar_url,
				})),
			].filter(
				(p) =>
					!directPeers.has(p.id) &&
					(p.label.toLowerCase().includes(query) || p.email?.toLowerCase().includes(query)),
			)
		: [];
	const title = activeConv ? chatTitle(activeConv, user.user_id) : "";
	const selectChat = (id: string) => {
		const show = () => route({ type: "chat", id });
		if (conversations.some((c) => c.conversation_id === id && c.is_hidden)) {
			run(async () => {
				await apiFetch("/api/v1/conversations/" + id + "/visibility", {
					body: { hidden: false },
				});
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
	const startChat = (id: string) =>
		run(async () => {
			const dm = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/dm", {
				body: { peer_user_id: id },
			});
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

	const submitGroup = (form: FormData) => {
		if (group === "invite" && !groupChat) return;
		const member_user_ids = form.getAll("members");
		if (groupChat && !member_user_ids.length) {
			setError(t("请选择要邀请的好友"));
			return;
		}
		run(async () => {
			let id = groupChat?.conversation_id;
			if (id)
				await apiFetch("/api/v1/conversations/" + id + "/members", {
					body: { member_user_ids },
				});
			else {
				const c = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/groups", {
					body: { title: form.get("name"), member_user_ids },
				});
				id = c.conversation_id;
			}
			await refreshWorkspace();
			selectChat(id);
			route({ type: "dismiss" });
		});
	};

	return {
		page: "workspace",

		tab,
		tabs,
		route,
		activeConv,
		name,
		user,
		error,
		setError,
		removal,
		removing,
		setRemoval,
		removeChat,
		group,
		groupChat,
		availableFriends,
		submitGroup,
		chats: {
			route,
			activeConv,
			activeConvId,
			title,
			user,
			run,
			refreshWorkspace,
			setRemoval,
			search,
			setSearch,
			query,
			results,
			matches,
			startChat,
			selectChat,
			history,
			messages,
			download,
			reply,
			setReply,
			draft,
			setDraft,
			uploading,
			upload,
			handleSendMessage,
		},
		contacts: { ...contacts, startChat, friends, incomingFriends, outgoing },
		settings: { name, user, setUser, language, setError, loggedOut },
	} as const;
}

export type WorkspaceModel = Extract<ReturnType<typeof useAppViewModel>, { page: "workspace" }>;
