import { useSyncExternalStore } from "react";
import { errors } from "../shared/errors";
import english from "./en.json";
import traditional from "./zh-Hant.json";

export const choices = ["system", "zh-Hans", "zh-Hant", "en"] as const;
type Choice = (typeof choices)[number];
type Language = Exclude<Choice, "system">;
const key = "stratchat.language";
function read(): Choice {
	try {
		const saved = localStorage.getItem(key);
		return choices.find((value) => value === saved) ?? "system";
	} catch {
		return "system";
	}
}

function resolve(choice: Choice): Language {
	if (choice !== "system") return choice;
	for (const tag of navigator.languages || [navigator.language]) {
		const lang = new Intl.Locale(tag).maximize();
		if (lang.language === "zh") return lang.script === "Hant" ? "zh-Hant" : "zh-Hans";
		if (lang.language === "en") return "en";
	}
	return "en";
}

let preference = read();
let language = resolve(preference);
export const locale = () => language;
export function t(key: keyof typeof english, argument?: string | number) {
	const text = language === "en" ? english[key] : language === "zh-Hant" ? traditional[key] : key;
	return argument === undefined ? text : text.replace("%@", () => String(argument));
}

export function failure(code: unknown) {
	const key =
		typeof code === "string" && Object.hasOwn(errors, code)
			? (code as keyof typeof errors)
			: "operation_failed";
	return t(errors[key]);
}

const listeners = new Set<() => void>();
function apply(choice: Choice) {
	preference = choice;
	language = resolve(choice);
	document.documentElement.lang = language;
	document.title = "StratChat — " + t("即时通讯");
	for (const listener of listeners) listener();
}
apply(preference);
window.addEventListener("languagechange", () => apply(preference));
window.addEventListener("storage", (event) => {
	if (!event.key || event.key === key) apply(read());
});
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
export function useLanguage() {
	useSyncExternalStore(subscribe, () => preference + language);
	return {
		preference,
		select(value: string) {
			const choice = choices.find((item) => item === value) ?? "system";
			try {
				localStorage.setItem(key, choice);
			} catch {
				/* Use this tab's choice. */
			}
			apply(choice);
		},
	};
}
