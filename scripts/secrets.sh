#!/usr/bin/env bash
set -euo pipefail

# Manage StratChat Cloudflare Worker production secrets safely via .prod.vars (modeled after stolnk).
CMD="${1:-check}"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROD_FILE="$DIR/.prod.vars"

REQUIRED_KEYS=(SESSION_SECRET RESEND_API_KEY EMAIL_FROM)
OPTIONAL_KEYS=(R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET APNS_MAC_BUNDLE_ID APNS_KEY_ID APNS_TEAM_ID APNS_BUNDLE_ID APNS_KEY_PEM APPLE_TEAM_ID REVIEW_EMAIL REVIEW_OTP)

case "$CMD" in
  init)
    if [[ ! -f "$PROD_FILE" ]]; then
      umask 077
      cp "$DIR/.prod.vars.example" "$PROD_FILE"
      SECRET="$(openssl rand -hex 32)"
      sed -i.bak "s/^SESSION_SECRET=$/SESSION_SECRET=$SECRET/" "$PROD_FILE" && rm -f "$PROD_FILE.bak"
      echo "Created $PROD_FILE with generated SESSION_SECRET. Fill in RESEND_API_KEY and APNS_* before pushing."
    else
      echo "$PROD_FILE already exists."
    fi
    ;;
  check)
    if [[ ! -f "$PROD_FILE" ]]; then
      echo "Missing $PROD_FILE. Run: npm run secrets:init" >&2
      exit 1
    fi
    missing=0
    for k in "${REQUIRED_KEYS[@]}"; do
      val="$(grep -E "^${k}=" "$PROD_FILE" | head -n1 | cut -d= -f2- || true)"
      if [[ -z "$val" ]]; then
        echo "  [MISSING required] $k"
        missing=1
      else
        echo "  [OK] $k"
      fi
    done
    for k in "${OPTIONAL_KEYS[@]}"; do
      val="$(grep -E "^${k}=" "$PROD_FILE" | head -n1 | cut -d= -f2- || true)"
      if [[ -z "$val" ]]; then
        echo "  [unset optional] $k"
      else
        echo "  [OK] $k"
      fi
    done
    exit "$missing"
    ;;
  push)
    bash "$0" check
    TMP_JSON="$(mktemp)"
    trap 'rm -f "$TMP_JSON"' EXIT
    node -e '
      const fs = require("fs");
      const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
      const out = {};
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (k === "DEV_EXPOSE_OTP" && v === "1") throw new Error("生产环境不能启用开发验证码");
        if (v) out[k] = v;
      }
      fs.writeFileSync(process.argv[2], JSON.stringify(out));
    ' "$PROD_FILE" "$TMP_JSON"
    npx wrangler secret bulk "$TMP_JSON"
    echo "Pushed non-empty secrets from .prod.vars to Cloudflare Worker."
    ;;
  *)
    echo "Usage: $0 [init|check|push]" >&2
    exit 1
    ;;
esac
