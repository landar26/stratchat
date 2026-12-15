/**
 * SSRF protection for outbound A2A HTTP requests.
 * Blocks private IPv4/IPv6 ranges, link-local metadata endpoints, and non-HTTPS URLs
 * unless explicitly permitted in local dev via `allowLocal`.
 */

const PRIVATE_HOST_PATTERNS = [
	/^localhost$/i,
	/^127\./,
	/^10\./,
	/^169\.254\./,
	/^192\.168\./,
	/^172\.(1[6-9]|2\d|3[0-1])\./,
	/^0\./,
	/^\[?::1\]?$/i,
	/^\[?fe80:/i,
	/^\[?fc00:/i,
	/^\[?fd[0-9a-f]{2}:/i,
	/\.internal$/i,
	/\.local$/i,
];

export function validateA2AEndpointUrl(
	rawUrl: string,
	options: { allowLocal?: boolean } = {},
): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error("Invalid A2A endpoint URL.");
	}

	if (url.protocol !== "https:") {
		if (!(options.allowLocal && url.protocol === "http:")) {
			throw new Error("A2A endpoint URL must use HTTPS.");
		}
	}

	if (url.username || url.password) {
		throw new Error("A2A endpoint URL must not embed credentials.");
	}

	const host = url.hostname.toLowerCase();
	if (!options.allowLocal) {
		for (const pattern of PRIVATE_HOST_PATTERNS) {
			if (pattern.test(host)) {
				throw new Error("A2A endpoint URL points to a blocked private/local host.");
			}
		}
	}

	return url;
}
