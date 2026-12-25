import assert from "node:assert/strict";
import test from "node:test";
import { initialRoute, navigate } from "../src/react-app/router.ts";

const inbox = initialRoute(null);
const chat = navigate(inbox, { type: "chat", id: "a" });

test("an invitation opens contacts without selecting a conversation", () => {
	assert.deepEqual(initialRoute("friend@example.com"), { ...inbox, tab: "friends" });
});

test("switching tabs preserves selection and opening a chat keeps the current tab", () => {
	const contacts = navigate(chat, { type: "tab", tab: "friends" });
	assert.equal(contacts.activeConvId, null);
	assert.deepEqual(navigate(contacts, { type: "tab", tab: "chats" }), chat);
	const friendChat = navigate(contacts, { type: "chat", id: "b" });
	assert.equal(friendChat.tab, "friends");
	assert.equal(friendChat.activeConvId, "b");
	const backToContacts = navigate(friendChat, { type: "back" });
	assert.equal(backToContacts.tab, "friends");
	assert.equal(backToContacts.activeConvId, null);
	assert.deepEqual(navigate(backToContacts, { type: "tab", tab: "chats" }), chat);
});

test("back dismisses the sheet before leaving the conversation", () => {
	const sheet = navigate(chat, { type: "group", mode: "invite" });
	assert.equal(sheet.group, "invite");
	assert.deepEqual(navigate(sheet, { type: "back" }), chat);
	assert.deepEqual(navigate(chat, { type: "back" }), inbox);
	assert.deepEqual(navigate(sheet, { type: "dismiss" }), chat);
});

test("hiding the active chat closes its invite sheet and prevents stale invites", () => {
	const sheet = navigate(chat, { type: "group", mode: "invite" });
	assert.equal(navigate(sheet, { type: "hidden", ids: ["b"] }), sheet);
	assert.deepEqual(navigate(sheet, { type: "hidden", ids: ["a"] }), inbox);
	assert.equal(navigate(inbox, { type: "group", mode: "invite" }), inbox);
	assert.deepEqual(navigate(sheet, { type: "reset" }), inbox);
});
