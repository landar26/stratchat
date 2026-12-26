#!/usr/bin/env bash
set -euo pipefail

# One-shot production deploy script: ensures D1 + R2 exist, builds, migrates remote D1, and deploys Worker.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

DB_NAME="stratchat-db"
WRANGLER_BACKUP=""

cleanup() {
	if [[ -n "$WRANGLER_BACKUP" && -f "$WRANGLER_BACKUP" ]]; then
		cp "$WRANGLER_BACKUP" "$DIR/wrangler.json"
		rm -f "$WRANGLER_BACKUP"
	fi
}
trap cleanup EXIT

find_d1_id() {
	local list_json
	list_json="$(npx wrangler d1 list --json)"
	node -e '
		const name = process.argv[1];
		const raw = (process.argv[2] || "").trim();
		const start = raw.indexOf("[");
		const end = raw.lastIndexOf("]");
		const items = JSON.parse(start >= 0 && end >= start ? raw.slice(start, end + 1) : raw);
		const match = Array.isArray(items) ? items.find((db) => db && db.name === name) : null;
		if (match && (match.uuid || match.database_id)) {
			process.stdout.write(String(match.uuid || match.database_id));
		}
	' "$DB_NAME" "$list_json"
}

echo "==> 1. Ensuring Cloudflare D1 database (${DB_NAME})..."
D1_ID="${D1_DATABASE_ID:-}"
if [[ -z "$D1_ID" ]]; then
	D1_ID="$(find_d1_id)"
fi
if [[ -z "$D1_ID" ]]; then
	npx wrangler d1 create "$DB_NAME"
	D1_ID="$(find_d1_id)"
fi
if [[ -z "$D1_ID" ]]; then
	echo "Error: Failed to resolve Cloudflare D1 database ID for ${DB_NAME}." >&2
	exit 1
fi

CURRENT_D1_ID="$(node -e '
	const fs = require("fs");
	const cfg = JSON.parse(fs.readFileSync("wrangler.json", "utf8"));
	process.stdout.write(String(cfg.d1_databases?.[0]?.database_id || ""));
')"
if [[ "$CURRENT_D1_ID" != "$D1_ID" ]]; then
	WRANGLER_BACKUP="$(mktemp "${TMPDIR:-/tmp}/wrangler.json.XXXXXX")"
	cp "$DIR/wrangler.json" "$WRANGLER_BACKUP"
	node -e '
		const fs = require("fs");
		const id = process.argv[1];
		const cfg = JSON.parse(fs.readFileSync("wrangler.json", "utf8"));
		cfg.d1_databases[0].database_id = id;
		fs.writeFileSync("wrangler.json", JSON.stringify(cfg, null, "\t") + "\n");
	' "$D1_ID"
fi

echo "==> 2. Ensuring Cloudflare R2 bucket (stratchat-media)..."
npx wrangler r2 bucket info stratchat-media >/dev/null 2>&1 || npx wrangler r2 bucket create stratchat-media

echo "==> 3. Building Worker + Web SPA..."
npm run build

echo "==> 4. Applying remote D1 migrations..."
npx wrangler d1 migrations apply DB --remote --force

echo "==> 5. Deploying to Cloudflare Workers..."
npx wrangler deploy
