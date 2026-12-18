import { t } from "./i18n";
import { chatTitle } from "./models";
import { useAppViewModel } from "./useAppViewModel";
import { Avatar, Badge, Icon, Sheet } from "./WorkspaceUI";
import { ChatsView } from "./ChatsView";
import { FriendsView } from "./FriendsView";
import { SettingsView } from "./SettingsView";
import "./workspace.css";

export function App() {
	const model = useAppViewModel();
	if (model.page === "loading") {
		return <div style={{ padding: 40, fontFamily: "system-ui" }}>{t("加载 StratChat...")}</div>;
	}

	if (model.page === "login") {
		const { email, setEmail, code, setCode, otpSent, otpSending, remaining, devCode, error, handleSendOtp, handleVerifyOtp } = model;
		return (
			<main className="authWrap">
				<div className="authCard">
					<img src="/favicon-192.png" alt="" width="52" />
					<h1 style={{ margin: "0 0 6px" }}>StratChat</h1>
					<p style={{ margin: "0 0 20px", color: "#64748b", fontSize: 14 }}>{t("与好友私聊，或创建群聊")}</p>
					<input
						className="field"
						placeholder={t("输入邮箱地址")}
						value={email}
						disabled={otpSending}
						onChange={(e) => setEmail(e.target.value)}
					/>
					{otpSent && (
						<>
							<input
								className="field"
								placeholder={t("6 位邮箱验证码")}
								value={code}
								onChange={(e) => setCode(e.target.value)}
							/>
							{devCode && (
								<div style={{ fontSize: 12, color: "#0f766e", marginBottom: 10 }}>
									{t("开发模式验证码：")}
									<strong>{devCode}</strong>
								</div>
							)}
							<button className="primary" disabled={otpSending} onClick={handleVerifyOtp}>
								{t("登录")}
							</button>
						</>
					)}
					<button
						className={otpSent ? "resend" : "primary"}
						disabled={otpSending || remaining > 0 || !email.trim()}
						onClick={handleSendOtp}
					>
						{otpSending ? t("发送中…") : remaining > 0 ? t("重新获取（%@s）", remaining)
							: otpSent ? t("重新获取") : t("发送 6 位验证码")}
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	if (model.page === "profile") {
		const { user, displayNameInput, setDisplayNameInput, handleSaveProfile, error } = model;
		return (
			<main className="authWrap">
				<div className="authCard">
					<h2>{t("设置昵称")}</h2>
					<p>{user.email}</p>
					<input
						className="field"
						placeholder={t("昵称")}
						maxLength={64}
						value={displayNameInput}
						onChange={(e) => setDisplayNameInput(e.target.value)}
					/>
					<button className="primary" disabled={!displayNameInput.trim()} onClick={handleSaveProfile}>
						{t("完成进入")}
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	const {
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
	} = model;
	const notice = error && (
		<button role="alert" className="error" onClick={() => setError(null)}>
			{error}
			<Icon name="close" size={16} />
		</button>
	);

	return (
		<div className={"workspace" + (activeConv ? " selected" : "")}>
			{removal && (
				<Sheet
					title={t("删除会话？")}
					busy={removing}
					close={() => setRemoval(null)}
					footer={
						<>
							<button disabled={removing} onClick={() => setRemoval(null)}>
								{t("取消")}
							</button>
							<button className="danger" disabled={removing} onClick={() => removeChat(removal)}>
								{t("删除会话")}
							</button>
						</>
					}
				>
					<p>
						{t(
							"仅从你的消息列表移除「%@」，保留聊天记录。收到新消息或搜索并打开后，会话会重新出现。",
							chatTitle(removal, user.user_id),
						)}
					</p>
				</Sheet>
			)}
			{!group && notice}
			{group && (
				<Sheet
					title={groupChat ? t("成员与邀请") : t("发起群聊")}
					close={() => route({ type: "dismiss" })}
					footer={
						<>
							<button onClick={() => route({ type: "dismiss" })}>{groupChat ? t("完成") : t("取消")}</button>
							{(!groupChat || availableFriends.length > 0) && (
								<button form="group" className="primary">
									{groupChat ? t("邀请") : t("创建")}
								</button>
							)}
						</>
					}
				>
					{notice}
					{groupChat && (
						<>
							<h3>{t("群成员 · %@", groupChat.members.length)}</h3>
							<div className="list">
								{groupChat.members.map((m) => (
									<div className="row" key={m.principal_id}>
										<Avatar
											src={m.avatar_url}
											name={m.display_name || t("成员")}
											kind={m.principal_type}
											size={32}
										/>
										{m.display_name}
									</div>
								))}
							</div>
						</>
					)}
					<form
						id="group"
						onSubmit={(event) => {
							event.preventDefault();
							submitGroup(new FormData(event.currentTarget));
						}}
					>
						{!groupChat && (
							<input required maxLength={80} pattern=".*\S.*" name="name" placeholder={t("群聊名称")} />
						)}
						{availableFriends.length > 0 && (
							<>
								<h3>{t("邀请好友")}</h3>
								<div className="list">
									{availableFriends.map((f) => (
										<label className="row" key={f.friendship_id}>
											<Avatar
												size={32}
												src={f.user.avatar_url}
												name={f.user.display_name || f.user.email || ""}
											/>
											<strong>{f.user.display_name || f.user.email}</strong>
											<input type="checkbox" name="members" value={f.user.user_id} />
										</label>
									))}
								</div>
							</>
						)}
					</form>
				</Sheet>
			)}

			<nav aria-label={t("主导航")}>
				<button
					className="profile"
					onClick={() => {
						route({ type: "tab", tab: "settings" });
					}}
				>
					<Avatar src={user.avatar_url} name={name} size={36} />
					<span className="identity">
						<strong>{name}</strong>
						<small>{user.email}</small>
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
							route({ type: "tab", tab: key });
						}}
					>
						<Icon name={key} size={20} />
						<span>{label}</span>
						<Badge count={count} />
					</button>
				))}
			</nav>
			{tab === "chats" ? (
				<ChatsView model={model.chats} />
			) : (
				<main className="page">
					<header>
						<h1>{tabs.find(([key]) => key === tab)?.[1]}</h1>
						{tab === "friends" && (
							<button onClick={() => route({ type: "group", mode: "create" })}>
								<Icon name="friends" size={16} />
								{t("发起群聊")}
							</button>
						)}
					</header>
					<div className="pageScroll">
						<div className="pageContent">
							{tab === "settings" ? (
								<SettingsView model={model.settings} />
							) : (
								<FriendsView model={model.contacts} />
							)}
						</div>
					</div>
				</main>
			)}
		</div>
	);
}
