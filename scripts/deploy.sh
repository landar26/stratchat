#!/usr/bin/env bash
set -euo pipefail

# One-shot production deploy script: ensures D1 + R2 exist, builds, migrates remote D1, and deploys Worker.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

echo "==> 1. Ensuring Cloudflare D1 database (stratchat-db)..."
npx wrangler d1 info stratchat-db --json >/dev/null 2>&1 || npx wrangler d1 create stratchat-db

echo "==> 2. Ensuring Cloudflare R2 bucket (stratchat-media)..."
npx wrangler r2 bucket info stratchat-media >/dev/null 2>&1 || npx wrangler r2 bucket create stratchat-media

echo "==> 3. Building Worker + Web SPA..."
npm run build

echo "==> 4. Applying remote D1 migrations..."
npx wrangler d1 migrations apply DB --remote --force

echo "==> 5. Deploying to Cloudflare Workers..."
npx wrangler deploy
