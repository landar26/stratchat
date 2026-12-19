import { t } from "./i18n";
import type { WorkspaceModel } from "./useAppViewModel";
import { useLayoutEffect, useRef } from "react";
import Markdown from "react-markdown";
import { chatTitle, metaOf, type Conversation, type User, type Message } from "./models";
import { Avatar, Badge, Icon, Inbox, Menu, chatTime } from "./WorkspaceUI";

// Keep untrusted reports as text and links. Remote images can track readers.
function Report({ text }: { text?: string }) {
	if (!text) return null;
	return (
		<div className="report">
			<Markdown
				skipHtml
				components={{
					img: ({ alt }) => <span>{alt || t("图片")}</span>,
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

function ChatMessage({
	m,
	activeConv,
	user,
	run,
	download,
	setReply,
}: {
	m: Message;
	activeConv: Conversation;
	user: User;
	run: (action: () => Promise<unknown>) => void;
	download: (key: string, name: string, size: number) => Promise<void>;
	setReply: (m: Message) => void;
}) {
	const mine = m.sender_id === user.user_id;
	const sender = mine ? user : activeConv.members.find((p) => p.principal_id === m.sender_id);
	const label = sender?.display_name || t("成员");
	const meta = metaOf(m);
	const groupLabel = !mine && activeConv.type === "group";
	return (
		<div className={"message" + (mine ? " mine" : "")}>
			<Avatar src={sender?.avatar_url} name={label} kind={m.sender_type} size={40} />
			<div className="messageBody">
				{groupLabel && (
					<div className="sender">
						<strong>{label}</strong>
						<time>{m.seq ? chatTime(m.created_at) : t("发送中…")}</time>
					</div>
				)}
				{typeof meta.quote === "string" && <div className="quote">{meta.quote}</div>}
				{m.type === "media" && typeof meta.key === "string" ? (
					<button
						className="file"
						onClick={() => run(() => download(String(meta.key), String(meta.name || m.content), Number(meta.size)))}
					>
						<Icon name="file" />
						{m.content}
						{typeof meta.size === "number" && <small>{Math.ceil(meta.size / 1024)} KB</small>}
					</button>
				) : (
					<div className="bubble">{m.type === "markdown" ? <Report text={m.content} /> : m.content}</div>
				)}
				{!groupLabel && <time>{m.seq ? chatTime(m.created_at) : t("发送中…")}</time>}
			</div>
			<button
				disabled={!m.seq}
				className="icon reply"
				title={t("引用回复")}
				aria-label={t("引用回复")}
				onClick={() => {
					setReply(m);
				}}
			>
				<Icon name="reply" size={16} />
			</button>
		</div>
	);
}
export function ChatsView({ model }: { model: WorkspaceModel["chats"] }) {
	const {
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
	} = model;
	const picker = useRef<HTMLInputElement>(null);
	const composer = useRef<HTMLTextAreaElement>(null);
	const end = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const field = composer.current;
		if (!field) return;
		field.style.height = "auto";
		field.style.height = field.scrollHeight + "px";
	}, [draft, activeConvId]);
	const log = useRef<HTMLDivElement>(null);
	const anchor = useRef<HTMLElement | null>(null);
	const position = useRef(0);
	const first = messages[0];
	const last = messages.at(-1);
	const older = () => {
		const row = log.current?.querySelector<HTMLElement>(".message");
		if (!row || !first || first.seq <= 1 || anchor.current || first.conversation_id !== activeConvId) return;
		anchor.current = row;
		position.current = row.getBoundingClientRect().top;
		run(async () => {
			try { await history(first.conversation_id, first.seq); }
			catch (error) {
				if (anchor.current === row) anchor.current = null;
				throw error;
			}
		});
	};
	useLayoutEffect(() => {
		const saved = anchor.current;
		if (saved && log.current && saved.isConnected) {
			log.current.scrollTop += saved.getBoundingClientRect().top - position.current;
		}
		anchor.current = null;
	}, [first?.seq, activeConvId]);
	const atBottom = useRef(true);
	useLayoutEffect(() => { atBottom.current = true; }, [activeConvId]);
	useLayoutEffect(() => {
		if (atBottom.current || last?.sender_id === user.user_id)
			end.current?.scrollIntoView({ block: "end" });
	}, [last?.client_msg_id, activeConvId]);

	return (
		<>
			<Inbox>
				<header>
					<h1>{t("消息")}</h1>
					<Menu label={t("新建")} icon="compose">
						<button onClick={() => route({ type: "group", mode: "create" })}>
							<Icon name="friends" />
							{t("发起群聊")}
						</button>
						<button
							onClick={() => {
								route({ type: "tab", tab: "friends" });
							}}
						>
							<Icon name="add" />
							{t("添加好友")}
						</button>
						<button onClick={() => run(refreshWorkspace)}>
							<Icon name="refresh" />
							{t("刷新")}
						</button>
					</Menu>
				</header>
				<label className="search">
					<Icon name="search" size={17} />
					<input
						type="search"
						aria-label={t("搜索会话")}
						placeholder={t("搜索联系人或群聊")}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
					/>
				</label>
				<div className="threads">
					{results.map((c) => {
						const label = chatTitle(c, user.user_id);
						const sender =
							c.type === "group" && c.members.find((m) => m.principal_id === c.last_sender_id)?.display_name;
						return (
							<button
								className="chatRow"
								key={c.conversation_id}
								aria-current={activeConvId === c.conversation_id ? "true" : undefined}
								onClick={() => selectChat(c.conversation_id)}
								onContextMenu={(e) => {
									if (!c.is_hidden) {
										e.preventDefault();
										setRemoval(c);
									}
								}}
							>
								<Avatar
									src={c.members.find((m) => m.principal_id !== user.user_id)?.avatar_url}
									name={label}
									kind={c.type}
								/>
								<span className="identity">
									<span className="line">
										<strong>{label}</strong>
										<time>{chatTime(c.updated_at)}</time>
									</span>
									<span className="line">
										<small>
											{c.is_hidden && t("已移除 · ")}
											{sender ? sender + "：" : ""}
											{c.last_preview || t("暂无消息")}
										</small>
										<Badge count={c.unread_count} />
									</span>
								</span>
							</button>
						);
					})}
					{matches.map((p) => (
						<button key={p.id} className="chatRow" onClick={() => startChat(p.id)}>
							<Avatar src={p.avatar} name={p.label} kind="user" />
							<span className="identity">
								<strong>{p.label}</strong>
								<small>{p.email}</small>
							</span>
							<Icon name="chats" />
						</button>
					))}
					{!results.length && !matches.length && (
						<p className="empty">{query ? t("没有匹配的会话") : t("从联系人 发起对话")}</p>
					)}
				</div>
			</Inbox>
			<main className="chat">
				{activeConv ? (
					<div className="thread" key={activeConv.conversation_id}>
						<header>
							<button
								className="icon back"
								aria-label={t("返回消息")}
								onClick={() => route({ type: "back" })}
							>
								<Icon name="back" />
							</button>
							<div className="identity">
								<strong>{title}</strong>
								{activeConv.type === "group" && <small>{t("%@ 位成员", activeConv.members.length)}</small>}
							</div>
							{activeConv.type === "group" && (
								<button
									className="icon"
									aria-label={t("成员与邀请")}
									title={t("成员与邀请")}
									onClick={() => route({ type: "group", mode: "invite" })}
								>
									<Icon name="friends" />
								</button>
							)}
							<Menu label={t("会话选项")} icon="more">
								<button onClick={() => run(() => history(activeConv.conversation_id))}>
									<Icon name="refresh" />
									{t("重新同步")}
								</button>
								<button className="danger" onClick={() => setRemoval(activeConv)}>
									<Icon name="trash" />
									{t("删除会话")}
								</button>
							</Menu>
						</header>
						<div className="messages" role="log" ref={log} aria-label={t("聊天消息")}
							onScroll={({ currentTarget: el }) => {
								if (anchor.current) position.current = anchor.current.getBoundingClientRect().top;
								atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
								if (el.scrollTop < 32 && !atBottom.current) older();
							}}>
							{first && first.seq > 1 && (
								<button className="older" onClick={older}>{t("加载更早消息")}</button>
							)}
							{messages
								.filter((m) => m.conversation_id === activeConvId)
								.map((m) => (
									<ChatMessage
										key={m.client_msg_id}
										m={m}
										activeConv={activeConv}
										user={user}
										run={run}
										download={download}
										setReply={(message) => {
											setReply(message);
											composer.current?.focus();
										}}
									/>
								))}
							<div ref={end} />
						</div>
						<div className="composer">
							{reply && (
								<div className="replyPreview">
									<span>
										{t("回复　")}
										{reply.content}
									</span>
									<button className="icon" aria-label={t("取消引用")} onClick={() => setReply(null)}>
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
							<Menu label={t("更多操作")} icon="add" placement="above">
								<button disabled={uploading} onClick={() => picker.current?.click()}>
									<Icon name="file" />
									{uploading ? t("上传中…") : t("发送图片或文件")}
								</button>
								{activeConv.type === "group" && (
									<button onClick={() => route({ type: "group", mode: "invite" })}>
										<Icon name="friends" />
										{t("邀请群成员")}
									</button>
								)}
							</Menu>
							<textarea
								aria-label={t("输入消息")}
								placeholder={activeConv.type === "group" ? t("输入群消息") : t("向 %@ 发送消息", title)}
								rows={1}
								ref={composer}
								value={draft}
								onChange={(e) => setDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
										e.preventDefault();
										void handleSendMessage();
									}
								}}
							/>
							<button
								className="send"
								aria-label={t("发送")}
								title={t("发送 (Enter)，换行 (Shift + Enter)")}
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
						<h2>{t("选择会话")}</h2>
					</div>
				)}
			</main>
		</>
	);
}
