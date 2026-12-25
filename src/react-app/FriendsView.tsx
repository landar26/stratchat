import { t } from "./i18n";
import type { WorkspaceModel } from "./useAppViewModel";
import { Avatar, Icon } from "./WorkspaceUI";

export function FriendsView({ model }: { model: WorkspaceModel["contacts"] }) {
	const {
		startChat,
		friends,
		incomingFriends,
		outgoing,
		friendEmail,
		changeEmail,
		found,
		searchFriends,
		inviteFriend,
		decide,
	} = model;
	return (
		<>
			<h3>{t("friends.add")}</h3>
			<form
				className="inline"
				onSubmit={(e) => {
					e.preventDefault();
					searchFriends();
				}}
			>
				<input
					type="email"
					placeholder={t("friends.emailPlaceholder")}
					value={friendEmail}
					onChange={(e) => {
						changeEmail(e.target.value);
					}}
				/>
				<button className="primary" disabled={!friendEmail.trim()}>
					{t("common.search")}
				</button>
			</form>
			{found && (
				<div className="list">
					{!found.length && <p className="empty">{t("error.user_missing")}</p>}
					{found.map((u) => (
						<div className="row" key={u.user_id}>
							<Avatar size={36} src={u.avatar_url} name={u.display_name || u.email || ""} />
							<div className="identity">
								<strong>{u.display_name || u.email}</strong>
								<small>{u.email}</small>
							</div>
							{friends.some((f) => f.user.user_id === u.user_id) ? (
								<button onClick={() => startChat(u.user_id)}>{t("chat.directMessage")}</button>
							) : (
								<button onClick={() => inviteFriend(u.user_id)}>{t("friends.sendRequest")}</button>
							)}
						</div>
					))}
				</div>
			)}
			{incomingFriends.length > 0 && (
				<>
					<h3>{t("friends.requests")}</h3>
					<div className="list">
						{incomingFriends.map((r) => (
							<div className="row" key={r.friendship_id}>
								<Avatar src={r.user.avatar_url} name={r.user.display_name || r.user.email || ""} />
								<div className="identity">
									<strong>{r.user.display_name || r.user.email}</strong>
									<small>{r.note || r.user.email}</small>
								</div>
								{(["reject", "accept"] as const).map((decision) => (
									<button
										key={decision}
										className={decision === "accept" ? "primary" : "danger"}
										onClick={() => decide(r.friendship_id, decision)}
									>
										{decision === "accept" ? t("common.accept") : t("common.decline")}
									</button>
								))}
							</div>
						))}
					</div>
				</>
			)}
			<h3>{t("friends.countHeader", friends.length)}</h3>
			<div className="list">
				{!friends.length && <p className="empty">{t("friends.empty")}</p>}
				{friends.map((f) => (
					<button className="row" key={f.friendship_id} onClick={() => startChat(f.user.user_id)}>
						<Avatar src={f.user.avatar_url} name={f.user.display_name || f.user.email || ""} size={38} />
						<span className="identity">
							<strong>{f.user.display_name || f.user.email}</strong>
							<small>{f.user.email}</small>
						</span>
						<Icon name="chats" />
					</button>
				))}
			</div>
			{outgoing.length > 0 && (
				<>
					<h3>{t("friends.sentRequests")}</h3>
					<div className="list">
						{outgoing.map((f) => (
							<div className="row" key={f.friendship_id}>
								<Avatar src={f.user.avatar_url} name={f.user.display_name || f.user.email || ""} size={34} />
								<strong>{f.user.display_name || f.user.email}</strong>
								<small>{t("friends.pending")}</small>
							</div>
						))}
					</div>
				</>
			)}
		</>
	);
}
