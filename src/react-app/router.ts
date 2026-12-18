export type Tab = "chats" | "friends" | "settings";
export type Route =
	| { type: "tab"; tab: Tab }
	| { type: "chat"; id: string }
	| { type: "back" }
	| { type: "group"; mode: "create" | "invite" }
	| { type: "dismiss" }
	| { type: "hidden"; ids: string[] }
	| { type: "reset" };

export interface Navigation {
	tab: Tab;
	activeConvId: string | null;
	group: "create" | "invite" | null;
}

export function initialRoute(invite: string | null): Navigation {
	return { tab: invite ? "friends" : "chats", activeConvId: null, group: null };
}

export function navigate(state: Navigation, route: Route): Navigation {
	switch (route.type) {
		case "tab":
			return { ...state, tab: route.tab, group: null };
		case "chat":
			return { tab: "chats", activeConvId: route.id, group: null };
		case "group":
			if (route.mode === "invite" && (!state.activeConvId || state.tab !== "chats")) return state;
			return { ...state, group: route.mode };
		case "dismiss":
			return { ...state, group: null };
		case "back":
			return state.group ? { ...state, group: null } : { ...state, activeConvId: null };
		case "hidden":
			if (!state.activeConvId || !route.ids.includes(state.activeConvId)) return state;
			return { ...state, activeConvId: null, group: state.group === "invite" ? null : state.group };
		case "reset":
			return initialRoute(null);
	}
}
