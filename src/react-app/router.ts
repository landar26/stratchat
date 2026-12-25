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
	selections: Partial<Record<Tab, string>>;
	group: "create" | "invite" | null;
}

export function initialRoute(invite: string | null): Navigation {
	return { tab: invite ? "friends" : "chats", activeConvId: null, selections: {}, group: null };
}

export function navigate(state: Navigation, route: Route): Navigation {
	switch (route.type) {
		case "tab":
			return { ...state, tab: route.tab, activeConvId: state.selections[route.tab] ?? null, group: null };
		case "chat":
			return {
				...state,
				activeConvId: route.id,
				selections: { ...state.selections, [state.tab]: route.id },
				group: null,
			};
		case "group":
			if (route.mode === "invite" && !state.activeConvId) return state;
			return { ...state, group: route.mode };
		case "dismiss":
			return { ...state, group: null };
		case "back": {
			if (state.group) return { ...state, group: null };
			const selections = { ...state.selections };
			delete selections[state.tab];
			return { ...state, activeConvId: null, selections };
		}
		case "hidden": {
			const hidden = new Set(route.ids);
			let changed = false;
			const selections: Partial<Record<Tab, string>> = {};
			for (const [k, v] of Object.entries(state.selections) as [Tab, string][]) {
				if (hidden.has(v)) changed = true;
				else selections[k] = v;
			}
			const activeHidden = Boolean(state.activeConvId && hidden.has(state.activeConvId));
			if (!changed && !activeHidden) return state;
			return {
				...state,
				activeConvId: activeHidden ? null : state.activeConvId,
				selections,
				group: activeHidden && state.group === "invite" ? null : state.group,
			};
		}
		case "reset":
			return initialRoute(null);
	}
}
