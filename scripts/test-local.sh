#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

state=$(mktemp -d)
worker=""
cleanup() {
  if [[ -n "$worker" ]]; then
    kill "$worker" 2>/dev/null || true
    wait "$worker" 2>/dev/null || true
  fi
  rm -rf "$state"
}
trap cleanup EXIT

# Never reuse development credentials or send emails and pushes from the test suite.
cat >"$state/.dev.vars" <<'VARS'
SESSION_SECRET=isolated-test-secret-for-local-worker-only
DEV_EXPOSE_OTP=1
REVIEW_EMAIL=review@stratchat.app
REVIEW_OTP=123456
RESEND_API_KEY=
VARS
wrangler d1 migrations apply DB --local --force --persist-to "$state/data"
# Keep signed local media URLs on the ephemeral test port, not the production route.
wrangler dev --local --no-infer-origin-from-routes --ip 127.0.0.1 --port 0 --env-file "$state/.dev.vars" \
  --persist-to "$state/data" >"$state/log" 2>&1 &
worker=$!
for _ in {1..60}; do
  url=$(sed -nE 's/.*Ready on (http:\/\/[^ ]+:[0-9]+).*/\1/p' "$state/log" | head -1)
  if [[ -n "$url" ]]; then
    STRATCHAT_URL="$url" npm run e2e
    exit 0
  fi
  kill -0 "$worker" 2>/dev/null || break
  sleep 0.5
done
cat "$state/log" >&2
exit 1
