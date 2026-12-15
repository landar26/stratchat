import { SignJWT, jwtVerify } from "jose";
import { ACCESS_TOKEN_TTL_SEC } from "../limits";

export interface AccessTokenClaims {
	sub: string; // user_id
	sid: string; // session_id
	did: string; // device_id
}

function secretKey(secret: string): Uint8Array {
	if (!secret || secret.length < 16) {
		throw new Error("SESSION_SECRET must be configured (at least 16 chars).");
	}
	return new TextEncoder().encode(secret);
}

export async function signAccessToken(
	secret: string,
	claims: AccessTokenClaims,
): Promise<{ token: string; expiresAt: number }> {
	const nowSec = Math.floor(Date.now() / 1000);
	const expSec = nowSec + ACCESS_TOKEN_TTL_SEC;
	const token = await new SignJWT({
		sid: claims.sid,
		did: claims.did,
	})
		.setProtectedHeader({ alg: "HS256" })
		.setSubject(claims.sub)
		.setIssuedAt(nowSec)
		.setExpirationTime(expSec)
		.sign(secretKey(secret));

	return { token, expiresAt: expSec * 1000 };
}

export async function verifyAccessToken(
	secret: string,
	token: string | null | undefined,
): Promise<AccessTokenClaims | null> {
	if (!token) return null;
	try {
		const { payload } = await jwtVerify(token, secretKey(secret), {
			algorithms: ["HS256"],
		});
		if (
			typeof payload.sub !== "string" ||
			typeof payload.sid !== "string" ||
			typeof payload.did !== "string"
		) {
			return null;
		}
		return {
			sub: payload.sub,
			sid: payload.sid,
			did: payload.did,
		};
	} catch {
		return null;
	}
}

export function extractBearer(request: Request): string | null {
	const header = request.headers.get("authorization");
	if (header?.toLowerCase().startsWith("bearer ")) {
		return header.slice(7).trim() || null;
	}
	const url = new URL(request.url);
	return url.searchParams.get("token");
}
