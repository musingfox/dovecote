# Deployment Runbook

This runbook covers deployment procedures, client provisioning, and operational verification for dovecote.

## Pre-Deployment Checklist

Before deploying to production:

1. **Run all tests locally**:
   ```bash
   bun test
   ```
   Ensure all tests pass.

2. **Verify cf authentication**:
   ```bash
   bunx cf auth whoami
   ```
   Confirm you're authenticated with the correct Cloudflare account.

3. **Review secrets configuration**:
   Ensure all required secrets are set (`bunx cf workers secrets list --worker dovecote`; write them with `bun run deploy:secrets`):
   - `HMAC_PEPPER`
   - `ADMIN_REVOKE_TOKEN`

   Notification channels are **not** secrets. Each channel is a
   `channel:<service>-<id>` record in `OAUTH_KV`; provision one with
   `bun run channel:add -- --env <env>`. Upgrading a deployment that still
   configures channels through worker secrets? Follow
   [Channel Cutover](#channel-cutover-worker-secrets-to-kv-records) below, in
   order.

## Users and Tokens (M1 auth model)

dovecote's root credential is the `dvct_*` API token. There is no password
login anywhere: browser OAuth (`/authorize`) asks the user to paste a
`dvct_*` token, the CLI logs in with `dovecote auth login --token`, and CI
exchanges a GitHub Actions OIDC id_token via `/v1/auth/github-oidc`.

### 1. First token — setup wizard

`bun run setup` mints the first token locally (step 6): it reuses the
server's `issueToken` over a `cf kv keys put` adapter, writes
the three KV index keys (`apitoken:`, `apitoken_hash:`, `apitoken_user:`),
and saves the token to `~/.config/dovecote/config.json`. The scope prompt
defaults to `dovecote:notify,dovecote:admin` so the bootstrap token can call
admin-scoped endpoints.

### 2. User records

User records live at `user:<username>` and carry the user's granted scopes.
Records are auto-provisioned with `algo:"oidc"` (placeholder, no credential
material) by the OIDC exchange, or written by the wizard (step 5).

Username charset: lowercase letters, digits, `_`, `-`, 1–64 chars.

### 3. Available scopes

- `dovecote:notify` – send notifications
- `dovecote:admin` – mint or revoke tokens, and list or renew other users'
  tokens. `/admin/revoke` and
  `/admin/bootstrap-client` are gated by `ADMIN_REVOKE_TOKEN`, not by a scope.

### 4. Required envs for the auth path

- `HMAC_PEPPER` (required) – `dvct_*` token hashing pepper; if missing,
  token issue/verify fails closed.
- `ADMIN_REVOKE_TOKEN` (optional) – enables `/admin/revoke` and
  `/admin/bootstrap-client`.
- `GITHUB_OIDC_EXPECTED_AUD` / `GITHUB_OIDC_ALLOWED_OWNER` (optional) –
  required only for the GitHub Actions OIDC exchange (L2).

### 5. Retired secrets (safe to delete)

Secrets belonging to auth mechanisms removed in M1 are no longer read by
the worker. List them with `bunx cf workers secrets list --worker dovecote` and delete any that are
not in the required set above (`bunx cf workers secrets delete <name> --worker dovecote`).

One exception this blanket rule would otherwise sweep up:

- **The two secrets whose names end in `_INSTANCES`** are the live channel
  configuration on any environment that has not been migrated yet. Deleting
  them before the cutover opens a window in which the worker has no channels
  at all and every notification fails. Leave them until you have completed
  [Channel Cutover](#channel-cutover-worker-secrets-to-kv-records) below; that
  procedure deletes them itself, as its last step.

## First-Time Client Provisioning

Claude.ai normally needs no provisioned client: it signs in with its client
metadata document (see the README). Provision a client when that fails, with
this flip-switch deployment sequence:

1. **Enable bootstrap endpoint**:
   ```bash
   echo '{"secrets":{"ENABLE_CLIENT_BOOTSTRAP":{"type":"secret_text","text":"1"}}}' \
     | bunx cf workers secrets bulk-edit --worker dovecote --file /dev/stdin
   ```

   `bulk-edit` deploys a new Worker version with the secret at once.

2. **Deploy with bootstrap enabled**:
   ```bash
   bunx cf deploy
   ```

3. **Provision the OAuth client** (set `$ADMIN_TOKEN` to the `ADMIN_REVOKE_TOKEN` value first):
   ```bash
   curl -X POST https://dovecote.example.com/admin/bootstrap-client \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{
       "clientName": "claude-desktop",
       "redirectUris": ["https://claude.ai/api/mcp/auth_callback"]
     }'
   ```

   Save the returned `client_id`. Bootstrapped clients are public, so no
   `client_secret` is returned.

4. **Disable bootstrap endpoint**:
   ```bash
   bunx cf workers secrets delete ENABLE_CLIENT_BOOTSTRAP --worker dovecote
   ```

5. **Deploy with bootstrap disabled**:
   ```bash
   bunx cf deploy
   ```

6. **Run smoke tests** (see [Smoke Test Verification](#smoke-test-verification) below).

## Smoke Test Verification

After any deployment, verify basic functionality:

```bash
TEST_BASE_URL=https://dovecote.example.com \
bun test test/e2e/smoke.test.ts
```

Or use the script shorthand (requires `TEST_BASE_URL`):

```bash
TEST_BASE_URL=https://dovecote.example.com bun run deploy:verify
```

Expected results:
- OAuth metadata endpoint returns valid configuration
- `/register` does not exist (returns 404)
- Bootstrap endpoint is gated (returns 404 when disabled)

Note: the full-flow tests (C5, C6) only run in local mode with MockKV.

## Observability

### Real-Time Logs

Workers Logs is enabled in every environment (`observability` in
`cloudflare.config.ts`), so the audit lines the worker prints can be queried in the
Cloudflare dashboard after the fact. Every send writes a `notify.send` audit
record with the sending token's `tokenId` and `label`.

Stream live Worker logs during traffic:

```bash
bunx cf observability tail --worker dovecote
```

The output is newline-delimited JSON, so it pipes straight into `jq`. For
staging, use `--worker dovecote-staging`.

### Audit Trail Inspection

The commands below take the `OAUTH_KV` namespace id from
`cloudflare.config.ts` (`$NAMESPACE_ID`).

List all audit events in KV:

```bash
bunx cf kv keys list --namespace-id "$NAMESPACE_ID" --prefix "audit:"
```

Retrieve a specific audit entry:

```bash
bunx cf kv keys get "audit:1714320000:abc-def-123" --namespace-id "$NAMESPACE_ID" --text
```

## 30-Day Rolling Baseline Metrics (DP5)

Establish operational baseline within 30 days post-deployment:

### 1. Audit Event Volume

Measure daily audit event creation rate:

```bash
# Count total audit entries
bunx cf kv keys list --namespace-id "$NAMESPACE_ID" --prefix "audit:" | jq '. | length'

# Divide by days since deployment to get avg daily rate
```

Typical baseline for single-user setup: 5-20 events/day (varies by MCP tool usage).

### 2. Rate Limit Triggers

Identify rate-limited requests via `bunx cf observability tail`:

```bash
bunx cf observability tail --worker dovecote | jq 'select(tostring | contains("rate_limited"))'
```

Or inspect the audit trail for `reason: "rate_limited"` in `notify.send`,
`token.*`, `auth.authorize`, `admin.revoke` or `admin.bootstrap` events.

Expected baseline: 0 triggers under normal operation.

### 3. Token Refresh Rotation Failures

No structured metric exists. Inspect token-related errors with
`bunx cf observability tail --worker dovecote` or Workers Logs. A refresh refused because the grant's
`dvct_*` token was revoked or expired returns `invalid_grant`.

## Channel Cutover: worker secrets to KV records

Channels used to be configured through two worker secrets, one per service,
whose names end in `_INSTANCES`. They now live one-per-record in KV as
`channel:<service>-<id>` (`src/channels/registry.ts`). The worker has no
environment-variable fallback, so an existing deployment needs a one-time
cutover, run once per environment.

> Editing this file: the two legacy secret names are deliberately not spelled
> out. `test/removal/channel-env-surface.test.ts` scans every tracked file for
> them and fails the build, so no document can re-teach an operator to write a
> dead variable back into production. Get the exact names from
> `bunx cf workers secrets list --worker dovecote`.

### Order of operations (do not reorder)

Run steps 1-7 against `staging` first, confirm it, then repeat the whole
sequence against `production`. The order matters in one direction only: the
worker must be able to read channels from KV **before** the secrets go away.
Deploying the KV-reading worker first, or deleting the secrets first, opens a
window in which the worker has no channels at all and every notification fails.

1. **Recover the current channel config.** `cf` cannot read a secret back,
   so take the JSON from wherever it was originally authored (password manager,
   provisioning script, local `.env`) and save it as `backup.json`:

   ```json
   {
     "telegram": [{ "id": "ops", "botToken": "...", "chatId": "..." }],
     "discord":  [{ "id": "alerts", "webhookUrl": "https://discord.com/api/webhooks/..." }]
   }
   ```

   A service value may also be the raw secret body as a single JSON string; it
   is parsed a second time, so the old value can be pasted in verbatim without
   hand-unwrapping it.

2. **Dry-run the migration.** Nothing is written. Every entry is validated with
   the same parser the worker uses, and one bad entry aborts the whole run.

   ```bash
   bun run channel:migrate -- --env staging --file backup.json --dry-run
   ```

   Fix every reported record before continuing. Note the limit of the
   all-or-nothing promise: it covers *validation*, not *transport*. If `cf`
   fails partway through the real run, earlier keys stay written; re-running is
   safe and converges, because every write is an unconditional put.

3. **Migrate.**

   ```bash
   bun run channel:migrate -- --env staging --file backup.json
   ```

4. **Read the records back before touching the deployment.**

   ```bash
   bunx cf kv keys list --namespace-id "$STAGING_NAMESPACE_ID" --prefix channel:
   ```

   Take `$STAGING_NAMESPACE_ID` from `cloudflare.config.ts`; the namespace is
   addressed by id, so this reads the deployed namespace. Expect exactly one
   `channel:<service>-<id>` key per channel. Do not proceed until this list is
   correct — this is the last checkpoint before the deployment changes.

5. **Deploy the worker that reads KV.**

   ```bash
   bunx cf deploy --mode staging
   ```

6. **Verify through the live read path.** Only this step proves the deployed
   worker actually resolves the records, rather than that the keys exist:

   ```bash
   dovecote channels list
   ```

   Every expected channel must appear. A record that is corrupt or disagrees
   with its own key is skipped rather than failing the call, so a channel
   *missing* here means a bad record, not an empty namespace. The reason is
   logged by the worker instead of being returned to the CLI — run
   `bunx cf observability tail --worker dovecote-staging` while repeating the call to see which record
   was rejected and why (`invalid JSON`, a parse error, or
   `record id '<id>' does not match its key`). Send one probe before moving on:

   ```bash
   dovecote channels test <channel-id>
   ```

7. **Only now, delete the legacy secrets.**

   ```bash
   bunx cf workers secrets list --worker dovecote-staging                 # the two names ending in _INSTANCES
   bunx cf workers secrets delete <NAME> --worker dovecote-staging        # once per name
   ```

8. **Repeat 1-7 for `production`.** `channel:migrate` has no default
   environment: `--env` is mandatory, and a real write to production stops to
   ask you to type `production` before anything is put. Anything else typed
   aborts with `production not confirmed — nothing was written` and exit 1.
   Confirm you are aimed at the right environment — a missing key and a wrong
   namespace both surface as `404: Not Found`, so an environment mix-up reads
   as "this channel does not exist yet" and writes the credential into the
   wrong namespace.

   `--dry-run` is not prompted, because it writes nothing. The prompt is read
   from the terminal rather than from stdin, so it still works when the
   document is piped in; with no terminal at all (CI, `</dev/null`) production
   is refused rather than assumed, so run the production step by hand.

### Rollback

Through step 6, rollback is a redeploy of the previous worker version: the
secrets are still present and the old worker still reads them. The KV records
written in step 3 are inert to the old worker, so leave them in place. After
step 7 there is no deployment to roll back to — recovery means re-creating the
secrets from `backup.json` and redeploying the old version, which is why
`backup.json` must survive until production is verified.

### Handling `backup.json`

`--file backup.json` leaves a plaintext file containing every bot token and
webhook URL on disk. Treat it as a live credential for its whole lifetime.

- Keep it out of the repository and out of any directory that syncs to a cloud
  service (iCloud Drive, Dropbox, OneDrive, Google Drive).
- Destroy it as soon as production is verified. On macOS, `rm -P backup.json`
  overwrites before unlinking (best-effort on APFS); shredding is not a
  substitute for the file never having existed.
- To avoid the file entirely, omit `--file` and pipe the document in on stdin:

  ```bash
  <your secret manager's read command> | bun run channel:migrate -- --env staging
  ```

### The stored credentials are readable — the CF API token is the real credential

Channel records are stored as plaintext JSON in KV. This is an accepted posture,
not an oversight. Anyone holding a Cloudflare API token that can read the
`OAUTH_KV` namespace can retrieve a live bot token:

```bash
bunx cf kv keys get "channel:telegram-<id>" --namespace-id "$PRODUCTION_NAMESPACE_ID" --text
```

Operate accordingly:

- The Cloudflare API token is the credential of record. Guard it at least as
  tightly as the bot tokens, and scope it to the minimum set of namespaces.
- If that token is ever exposed, assume every channel credential is exposed.
  Rotate all Telegram bot tokens via BotFather, regenerate every Discord webhook
  URL, then write the new values back with
  `bun run channel:add -- --env <env> --force` or by re-running
  `channel:migrate`. Records are overwritten unconditionally, so a re-run is the
  rotation.
- Revoking the Cloudflare token alone is not sufficient: anything already read
  out of KV stays valid until the bot tokens themselves are rotated.

### Credentials stay off process arguments

`channel:add`, `channel:migrate` and the setup wizard write via
`cf kv keys put <key> --namespace-id <id> --file /dev/stdin` and send the
credential on stdin, so no other user on the machine can read it from `ps`.
`seed-user.mjs` is the exception: it takes `--password` and `--pepper` as
arguments, so run it only on a machine you control.

## Related Documentation

- [Client Bootstrap Guide](./client-bootstrap.md) – Detailed OAuth client setup instructions
- [Audit Trail Schema](../src/auth/audit.ts) – AuditEvent type definitions
- [E2E Test Configuration](../test/e2e/config.ts) – Local vs remote test modes
