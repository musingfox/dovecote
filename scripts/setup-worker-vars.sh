#!/usr/bin/env bash
set -euo pipefail

echo "Setting secrets for Cloudflare Worker..."
echo ""

if [[ -n "${WRANGLER_ENV:-}" ]]; then
  echo "Error: WRANGLER_ENV is no longer read; set CF_MODE=staging or CF_MODE=production"
  exit 1
fi
# cloudflare.config.ts mode: staging or production (the default); it rejects any other
CF_MODE="${CF_MODE:-production}"
WORKER_NAME="$(bun -e 'const config = (await import("./cloudflare.config.ts")).default; console.log((await config({ mode: process.argv[1], isPreview: false })).worker.name)' "$CF_MODE")"

# Check if .dev.vars exists for reading defaults
DEV_VARS_PATH=".dev.vars"
if [[ -f "$DEV_VARS_PATH" ]]; then
  echo "Reading defaults from $DEV_VARS_PATH..."
  source <(grep -v '^#' "$DEV_VARS_PATH" | sed 's/^/export /')
fi

# HMAC_PEPPER is required (dvct_* token hashing)
if [[ -z "${HMAC_PEPPER:-}" ]]; then
  read -p "Enter HMAC_PEPPER (required, generate with: openssl rand -base64 32): " HMAC_PEPPER
  if [[ -z "$HMAC_PEPPER" ]]; then
    echo "Error: HMAC_PEPPER is required"
    exit 1
  fi
fi

# Secrets travel on stdin: jq reads them from the environment, so they never
# appear in the argv of jq or cf. bulk-edit deploys a new version at once.
put_secret() {
  local name="$1"
  SECRET_NAME="$name" jq -n '{secrets: {(env.SECRET_NAME): {type: "secret_text", text: env[env.SECRET_NAME]}}}' \
    | cf workers secrets bulk-edit --worker "$WORKER_NAME" --file /dev/stdin
}

echo "Setting HMAC_PEPPER..."
export HMAC_PEPPER
put_secret HMAC_PEPPER

# Optional: ADMIN_REVOKE_TOKEN
if [[ -z "${ADMIN_REVOKE_TOKEN:-}" ]]; then
  read -p "Enter ADMIN_REVOKE_TOKEN (optional, press Enter to skip): " ADMIN_REVOKE_TOKEN
fi
if [[ -n "$ADMIN_REVOKE_TOKEN" ]]; then
  echo "Setting ADMIN_REVOKE_TOKEN..."
  export ADMIN_REVOKE_TOKEN
  put_secret ADMIN_REVOKE_TOKEN
fi

echo ""
echo "Secrets set successfully!"
