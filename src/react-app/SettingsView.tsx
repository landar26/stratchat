import { t } from "./i18n";
import type { WorkspaceModel } from "./useAppViewModel";
import { useProfileViewModel } from "./useProfileViewModel";
import { AvatarCrop } from "./AvatarCrop";
import type { User } from "./models";
import { Avatar, Sheet } from "./WorkspaceUI";

function EditProfile({ user, saved }: { user: User; saved: (user: User) => void }) {
	const {
		name,
		setName,
		source,
		setSource,
		setAvatar,
		open,
		setOpen,
		busy,
		error,
		picker,
		preview,
		choose,
		save,
		edit,
	} = useProfileViewModel(user, saved);

	if (source)
		return (
			<AvatarCrop
				image={source}
				finish={(jpeg) => {
					if (jpeg) setAvatar(jpeg);
					source.close();
					setSource(undefined);
				}}
			/>
		);

	return (
		<>
			<button onClick={edit}>{t("编辑资料")}</button>
			{open && (
				<Sheet
					title={t("编辑资料")}
					busy={busy}
					close={() => setOpen(false)}
					footer={
						<button className="primary" disabled={busy || !name.trim()} onClick={save}>
							{t("保存")}
						</button>
					}
				>
					<div className="row">
						<Avatar name={name} src={preview} size={72} />
						<input
							ref={picker}
							type="file"
							hidden
							accept="image/*"
							onChange={(e) => {
								const file = e.target.files?.[0];
								e.target.value = "";
								if (file) void choose(file);
							}}
						/>
						<button disabled={busy} onClick={() => picker.current?.click()}>
							{t("更换头像")}
						</button>
						{preview && (
							<button disabled={busy} onClick={() => setAvatar(null)}>
								{t("移除头像")}
							</button>
						)}
					</div>
					<label>
						{t("昵称")}
						<input
							className="field"
							disabled={busy}
							maxLength={64}
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</label>
					{error && <p role="alert">{error}</p>}
				</Sheet>
			)}
		</>
	);
}

export function SettingsView({ model }: { model: WorkspaceModel["settings"] }) {
	const { name, user, setUser, language, setError, loggedOut } = model;
	return (
		<>
			<h3>{t("我的账号")}</h3>
			<div className="list">
				<div className="row">
					<Avatar src={user.avatar_url} name={name} size={48} />
					<div className="identity">
						<strong>{name}</strong>
					</div>
					<EditProfile user={user} saved={setUser} />
				</div>
				{user.email && (
					<div className="row">
						<strong>{t("邮箱")}</strong>
						{user.email}
					</div>
				)}
				<div className="row">
					<strong>{t("当前设备")}</strong>
					{t("Web 浏览器")}
				</div>
				<div className="row">
					<label htmlFor="language">{t("语言")}</label>
					<select
						id="language"
						value={language.preference}
						onChange={(e) => {
							setError(null);
							language.select(e.target.value);
						}}
					>
						<option value="system">{t("跟随系统")}</option>
						<option value="zh-Hans">简体中文</option>
						<option value="zh-Hant">繁體中文</option>
						<option value="en">English</option>
					</select>
				</div>
			</div>
			<button className="danger logout" onClick={loggedOut}>
				{t("退出登录")}
			</button>
		</>
	);
}
