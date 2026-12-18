import { ApiError } from "./errors";
import { randomToken } from "./crypto";
import type { Env } from "../env";

export const avatarPrefix = "/api/v1/media/avatars/";
export const avatarDataPrefix = "data:image/jpeg;base64,";

// Clients crop and re-encode photos. Check the JPEG frame before publishing a thumbnail.
function isThumbnail(data: Uint8Array) {
	const word = (i: number) => (data[i] << 8) | data[i + 1];
	if (word(0) !== 0xffd8 || word(data.length - 2) !== 0xffd9) return false;
	let frame = false;
	for (let i = 2; i + 4 < data.length;) {
		if (data[i] !== 0xff) return false;
		const marker = data[i + 1];
		const length = word(i + 2);
		if (length < 2 || i + 2 + length >= data.length - 2) return false;
		if (marker === 0xc0 || marker === 0xc2) {
			if (frame || length < 11 || word(i + 5) !== 256 || word(i + 7) !== 256) return false;
			frame = true;
		} else if (marker === 0xda) return frame && length >= 8;
		i += 2 + length;
	}
	return false;
}

export async function storeAvatar(env: Env, value: string) {
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.from(atob(value.slice(avatarDataPrefix.length)), (x) => x.charCodeAt(0));
		if (!isThumbnail(bytes)) throw new Error();
	} catch {
		throw new ApiError(400, "invalid_avatar");
	}
	const file = randomToken(24) + ".jpg";
	await env.MEDIA.put("avatars/" + file, bytes);
	return avatarPrefix + file;
}

export async function deleteAvatar(env: Env, path?: string | null) {
	if (path?.startsWith(avatarPrefix)) await env.MEDIA.delete("avatars/" + path.slice(avatarPrefix.length));
}
