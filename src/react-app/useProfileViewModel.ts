import { useRef, useState } from "react";
import { apiFetch } from "./api";
import { t } from "./i18n";
import type { User } from "./models";

export function useProfileViewModel(user: User, saved: (user: User) => void) {
	const [name, setName] = useState(user.display_name ?? "");
	const [source, setSource] = useState<ImageBitmap>();
	const [avatar, setAvatar] = useState<string | null>();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const picker = useRef<HTMLInputElement>(null);
	const preview = avatar === undefined ? user.avatar_url : avatar;

	async function choose(file: File) {
		setBusy(true);
		setError("");
		try {
			setSource(await createImageBitmap(file));
		} catch {
			setError(t("profile.invalidImage"));
		} finally {
			setBusy(false);
		}
	}

	async function save() {
		setBusy(true);
		try {
			const result = await apiFetch<{ user: User }>("/api/v1/auth/profile", {
				method: "PATCH",
				body: { display_name: name.trim(), avatar_url: avatar },
			});
			saved(result.user);
			setOpen(false);
		} catch {
			setError(t("profile.saveFailed"));
		} finally {
			setBusy(false);
		}
	}

	return {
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
		edit() {
			setName(user.display_name ?? "");
			setAvatar(undefined);
			setError("");
			setOpen(true);
		},
	};
}
