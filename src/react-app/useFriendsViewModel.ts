import { useRef, useState } from "react";
import type { User } from "./models";
import { apiFetch } from "./api";

export function useFriendsViewModel(
	friendInvite: string | null,
	run: (action: () => Promise<unknown>) => void,
	refreshWorkspace: () => Promise<void>,
) {
	const [found, setFound] = useState<User[] | null>(null);
	const [friendEmail, setFriendEmail] = useState(friendInvite ?? "");
	const revision = useRef(0);
	const changeEmail = (value: string) => {
		revision.current++;
		setFriendEmail(value);
		setFound(null);
	};
	const searchFriends = () =>
		run(async () => {
			const request = ++revision.current;
			const result = await apiFetch<{ users: User[] }>(
				"/api/v1/friends/search?q=" + encodeURIComponent(friendEmail.trim()),
			);
			if (request === revision.current) setFound(result.users);
		});
	const inviteFriend = (id: string) =>
		run(async () => {
			await apiFetch("/api/v1/friends/requests", {
				body: { target_user_id: id },
			});
			changeEmail("");
			await refreshWorkspace();
		});
	const decide = (id: string, decision: "accept" | "reject") =>
		run(async () => {
			await apiFetch("/api/v1/friends/requests/" + id + "/" + decision, { method: "POST" });
			await refreshWorkspace();
		});
	return { friendEmail, changeEmail, found, searchFriends, inviteFriend, decide };
}
