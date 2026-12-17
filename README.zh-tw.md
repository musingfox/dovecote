# Dovecote

[![CI](https://github.com/musingfox/dovecote/actions/workflows/ci.yml/badge.svg)](https://github.com/musingfox/dovecote/actions/workflows/ci.yml)

[English](./README.md)

Dovecote 是部署在 Cloudflare Workers 上、可自行架設的通知閘道。AI agent、script 與 CI job 透過同一個需要認證的端點把訊息送到 Telegram 與 Discord，這個端點同時以 MCP server 與 REST API 兩種形式提供。

## 要解決的問題

長時間執行的 agent（Claude Code session、Claude.ai 對話、CI pipeline、cron job）需要一個方法告訴人「做完了」或「失敗了」。這些呼叫端大多不會說 MCP，headless 的呼叫端也沒辦法點完互動式的 OAuth 流程。如果每個呼叫端都各自拿一份 bot token 或 webhook URL，頻道憑證就會散落在每台機器與每個 workflow 裡。Dovecote 把頻道憑證集中在一處，並讓每個呼叫端透過適合它的身分流程，取得一把有 scope、可撤銷的 token。

## 特色

- **MCP server**：位於 `/mcp`，走 stateless Streamable HTTP，提供 `send_notification` 與 `list_channels` 兩個 tool。可以當 Claude.ai 的 custom connector，也可以從 Claude Code 使用。
- **OAuth 2.1 授權伺服器**：建構在 [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) 之上。每個 authorization code flow 都必須用 PKCE，且只接受 S256，提供 RFC 8414 授權伺服器 metadata 與 RFC 9728 protected resource metadata 供 MCP client discovery，並且不開放動態客戶端註冊。
- **無密碼登入**：`/authorize` 頁面接受貼上的 `dvct_*` API token，整個系統裡不存在使用者密碼。
- **四條身分路徑，一個認證 context**：MCP client 使用綁定 `dvct_*` token 的 OAuth access token；CLI 儲存貼上的 `dvct_*` token；GitHub Actions 在 `/v1/auth/github-oidc` 用 OIDC `id_token` 換 token（會驗證簽章、audience、到期時間與 repository owner，token 上限 15 分鐘）；Cloudflare Worker 以同樣方式在 `/v1/auth/cloudflare-oidc` 用 `oidc_tokens` binding 給的 JWT 換 token，並比對 Worker ID 允許清單。
- **REST API**：`/v1/*` 給不支援 MCP 的呼叫端使用。`openapi.json` 由 zod contract 產生，與程式碼不一致時 CI 會失敗。
- **配套的 CLI 與 GitHub Action**：`dovecote` CLI 以貼上的 `dvct_*` token 登入，並以 Linux、macOS、Windows 的獨立執行檔發布。`setup-dovecote` action 在 workflow 裡安裝 CLI，並用 `SHA256SUMS` 驗證。

## 架構

```mermaid
flowchart LR
  MCPC["MCP client<br/>Claude.ai / Claude Code"]
  CLI["dovecote CLI<br/>curl / cron"]
  GHA["GitHub Actions"]
  CFW["你的其他 Worker"]

  subgraph Worker["Cloudflare Worker (Hono root router)"]
    OP["OAuthProvider<br/>/authorize /token /.well-known/*"]
    MCPS["/mcp<br/>MCP server"]
    EX["/v1/auth/github-oidc<br/>/v1/auth/cloudflare-oidc"]
    BM["/v1/* bearer middleware<br/>dvct_* tokens"]
    SVC["Services<br/>scope checks + audit"]
    REG["Channel registry"]
  end

  KV[("Workers KV: OAUTH_KV<br/>OAuth grants, token hashes,<br/>channels, audit, rate limits")]
  TG["Telegram Bot API"]
  DC["Discord webhook"]

  MCPC -- "OAuth 2.1 + PKCE" --> OP
  OP -- "validated bearer" --> MCPS
  GHA -- "OIDC id_token for dvct_*" --> EX
  CFW -- "OIDC JWT for dvct_*" --> EX
  CLI -- "Bearer dvct_*" --> BM
  GHA -- "Bearer dvct_*" --> BM
  CFW -- "Bearer dvct_*" --> BM
  MCPS --> SVC
  BM --> SVC
  SVC --> REG
  REG --> TG
  REG --> DC
  Worker -.-> KV
```

HTTP API 是主幹，MCP 是架在上面的一個 adapter。兩條認證路徑都產出同一個 `AuthCtx`，所以 service layer 不知道是哪一種協定呼叫它。決策理由見 [ADR 0001](./docs/decisions/0001-http-api-trunk-and-dual-auth.md)。

**技術棧**：Cloudflare Workers 上的 TypeScript、Hono、`@modelcontextprotocol/sdk`、`@cloudflare/workers-oauth-provider`、`jose`（驗證 OIDC JWT）、zod 搭配 `zod-to-openapi`、Workers KV、Bun（測試與 CLI 執行檔）、`cf` CLI。

## 快速開始

需要 [Bun](https://bun.sh) 與一個 Cloudflare 帳號。`cf` CLI 會以 dev dependency 安裝。

```bash
git clone https://github.com/musingfox/dovecote.git
cd dovecote
bun install
bunx cf auth login
bunx cf kv namespaces create --title OAUTH_KV
```

把 `cf` 印出的 namespace id 寫進 `cloudflare.config.ts`，取代 `staging` 與預設（production）兩份設定裡 `OAUTH_KV` binding 的 `id`。repo 裡提交的 id 屬於 maintainer 的帳號。接著執行設定精靈：

```bash
bun run setup -- --env production
```

精靈會產生並推送 `HMAC_PEPPER` 與 `ADMIN_REVOKE_TOKEN` 兩個 secret、提示你新增 Telegram 或 Discord 頻道、部署 worker、建立第一個使用者、把 CLI token 寫入 `~/.config/dovecote/config.json`，最後執行 `bun run verify`。不帶 `--env` 時目標是 staging。產生的 secret 也會寫到 `~/.dovecote/secrets-<env>.txt`（mode 0600），請移到密碼管理器後刪除該檔案。

要接上 Claude.ai，新增 custom connector 時只要填 MCP 端點 URL，**務必包含 `/mcp` 後綴**，例如 `https://dovecote.example.com/mcp`，OAuth client ID 留空即可：Claude.ai 會用它公開的 client metadata document 表明身分（2026-11-04 已在 staging 驗證）。只填 base URL 會讓 OAuth discovery 失敗，畫面顯示「Authorization with the MCP server failed.」。之後 Claude 會跳轉到 `/authorize`，在那裡貼上 `dvct_*` token。connector 會一直綁定這把 token：token 一旦撤銷或過期，`/mcp` 大約一分鐘內（Workers KV 的傳播時間）就會拒絕這個 connector，它的 refresh 也會回 `invalid_grant`，Claude 便會要求你重新登入。如果 connector 這樣無法登入，再照 [docs/client-bootstrap.md](./docs/client-bootstrap.md) 配置一個 OAuth client 並填入它的 client ID，精靈不會建立 client。Claude Code 的 client metadata document 也在接受之列，但 Claude Code 用它登入的流程還沒有驗證過。

無法走 OAuth 的 MCP client，例如用固定 header 的 Claude Code、會注入 header 的雲端環境或腳本，可以直接把 `dvct_*` token 當成 bearer 送出：

```bash
claude mcp add --transport http dovecote https://dovecote.example.com/mcp --header "Authorization: Bearer dvct_…"
```

這個 token 需要 `dovecote:notify` scope。token 一旦撤銷或過期，client 大約一分鐘內（Workers KV 的傳播時間）就會被拒絕。

要從 shell 發送，先安裝 CLI（見 [CLI](#cli)），再執行：

```bash
dovecote ping
dovecote notify telegram-ops --text "hello from dovecote"
```

頻道 id 的格式是 `<service>-<id>`。精靈預設的 instance id 是 `ops`，所以用預設值建立的 Telegram 頻道是 `telegram-ops`。

## MCP tools

| Tool | 說明 |
|------|------|
| `send_notification` | 發送訊息（`text`、`embed`、`attachment` 或其組合）到指定頻道 |
| `list_channels` | 列出已設定的通知頻道 |

兩個 tool 都需要 `dovecote:notify` scope。

## HTTP API

| 端點 | 認證 | 用途 |
|------|------|------|
| `GET /health` | 無 | 存活檢查與最低支援的 CLI 版本 |
| `POST /v1/notify` | `dvct_*` | 發送通知 |
| `GET /v1/channels` | `dvct_*` | 列出頻道 |
| `GET /v1/auth/whoami` | `dvct_*` | 顯示呼叫者的身分與 scope |
| `GET` / `POST /v1/tokens` | `dvct_*` | 列出或簽發 API token |
| `POST /v1/tokens/:tokenId/renew` | `dvct_*` | 續期 token（OIDC 換來的 token 會被拒絕） |
| `DELETE /v1/tokens/:tokenId` | `dvct_*` | 撤銷 token |
| `POST /v1/auth/github-oidc` | GitHub OIDC `id_token` | 用 GitHub Actions 身分換短效的 `dvct_*` token |
| `POST /v1/auth/cloudflare-oidc` | Cloudflare Workers OIDC JWT | 用 Worker 身分換短效的 `dvct_*` token |

[`openapi.json`](./openapi.json) 收錄上表所有端點的 schema，用 `bun run openapi:gen` 重新產生。worker 設好 `GITHUB_OIDC_EXPECTED_AUD` 與 `GITHUB_OIDC_ALLOWED_OWNER` 之前，GitHub OIDC 端點會回 503。

Cloudflare 端點要設好 `CLOUDFLARE_OIDC_ACCOUNT_ID`、`CLOUDFLARE_OIDC_ALLOWED_WORKERS`（逗號分隔的 Worker ID）與 `CLOUDFLARE_OIDC_EXPECTED_AUD`，否則回 503。audience 請用該部署自己的網址，呼叫端 Worker 的 `oidc_tokens` binding 也設成同一個值，這樣發給 staging 的 JWT 就不能拿到正式環境使用。Worker 以 POST 送出 `{"id_token": "<JWT>"}`。Cloudflare 建議把這個 binding 放在獨立的 gateway Worker，由其他 Worker 透過 service binding 呼叫；`gateway/` 就是這個 Worker，名稱是 `dovecote-ntfy`。呼叫端用 `bindings.worker({ worker: "dovecote-ntfy" })` 綁定它，再呼叫 `await env.NTFY.notify({ channel, text })`。在 `gateway/` 執行 `bunx cf deploy --mode <staging|production>` 部署，並把部署印出的 Worker ID 填進 `CLOUDFLARE_OIDC_ALLOWED_WORKERS`。

## CLI

CLI 以 linux-x64、linux-arm64、darwin-x64、darwin-arm64、windows-x64 的獨立執行檔發布。release 在 [GitHub Releases](https://github.com/musingfox/dovecote/releases) 以 `cli-v<semver>` 標記，並附 `SHA256SUMS` 檔。執行檔目前還沒有程式碼簽章，見 [ADR 0003](./docs/decisions/0003-cli-binary-distribution.md) 與 [ADR 0004](./docs/decisions/0004-cli-binary-signing-direction.md)。

### 本機安裝

下載對應平台的壓縮檔，用 `SHA256SUMS` 驗證後解壓，把 `dovecote` 放進 `PATH`。如果 `bun run setup` 已經寫好 `~/.config/dovecote/config.json`，CLI 就能直接使用；否則從 stdin 貼上 `dvct_*` token 登入：

```bash
dovecote auth login --server-url https://dovecote.example.com
dovecote ping
dovecote notify telegram-ops --text "hello from cli"
```

token 存在 `$XDG_CONFIG_HOME/dovecote/config.json`（mode 0600），剩餘效期少於 14 天時 CLI 會自動續期。完整指令清單（`auth`、`notify`、`channels`、`tokens`、`ping`）請執行 `dovecote --help`。

### GitHub Actions

```yaml
- uses: musingfox/dovecote/.github/actions/setup-dovecote@cli-v0.3.1
  with:
    version: "0.3.1"
    server-url: https://dovecote.example.com
    token: ${{ secrets.DOVECOTE_TOKEN }}

- run: dovecote notify telegram-ops --text "deploy complete"
```

action 會把 `token` 與 `server-url` 匯出成 `DOVECOTE_TOKEN` 與 `DOVECOTE_SERVER_URL`，供同一個 job 後續的步驟使用。token 配置、支援的 runner 與疑難排解，見 [docs/setup-dovecote-runbook.md](./docs/setup-dovecote-runbook.md)。

### 從其他 Claude Code session 使用

`~/.config/dovecote/config.json` 有 token 之後，其他 Claude Code session 就能呼叫 CLI。安裝隨附的 skill，讓 agent 找得到它：

```bash
mkdir -p ~/.claude/skills
cp -R .claude/skills/dovecote-notify ~/.claude/skills/
```

這個 skill（[.claude/skills/dovecote-notify/SKILL.md](./.claude/skills/dovecote-notify/SKILL.md)）會在「notify me」、「send to Telegram」、「alert me when X finishes」這類請求時觸發，並執行 `dovecote notify`。

## 手動部署

第一次部署用精靈就夠了。若要自己逐步執行：

1. **登入**：執行 `bunx cf auth login`，並照[快速開始](#快速開始)建立 KV namespace。
2. **設定 secret**：執行 `bun run deploy:secrets`。script 會提示輸入 `HMAC_PEPPER`，環境裡有 `ADMIN_REVOKE_TOKEN` 時一併設定，並以 `.dev.vars` 的值作為預設。staging 環境請執行 `CF_MODE=staging bun run deploy:secrets`。頻道不是 secret，每個頻道是 `OAUTH_KV` 裡的一筆 `channel:<service>-<id>` 記錄。用 `bun run channel:add -- --env production` 新增，或用 `bun run channel:migrate -- --env production --file backup.json` 匯入以 `telegram` 與 `discord` 為 key 的 JSON 物件。
3. **部署 worker**：執行 `bun run deploy`。production 沒有 `workers.dev` 網址，因為 `cloudflare.config.ts` 設了 `workersDev: false`：OAuth token 綁定簽發時的網域，只留一個網域，每個 client 就只需要登入一次。請在 Cloudflare dashboard 替 `dovecote` Worker 綁定自訂網域；若想改用 `workers.dev` 網址，就把它設成 `workersDev: true`。staging 仍保留 `workers.dev` 網址。
4. **驗證**：執行 `TEST_BASE_URL=https://dovecote.example.com bun run deploy:verify`。smoke tests 會檢查 OAuth metadata、`/register` 是否不存在，以及端點可用性。

若是升級既有部署、頻道還放在 worker secret 裡，請照 [Channel Cutover](./docs/deploy-runbook.md#channel-cutover-worker-secrets-to-kv-records) 的順序做：先部署再 migrate，或先刪舊 secret，都會讓所有頻道消失。客戶端配置與維運細節見 [docs/deploy-runbook.md](./docs/deploy-runbook.md) 與 [docs/client-bootstrap.md](./docs/client-bootstrap.md)。

## 開發

```bash
bun install
cp .dev.vars.example .dev.vars   # then set HMAC_PEPPER
bun run dev                      # cf dev --mode staging
bun test                         # unit tests
bun run typecheck
```

頻道不從 `.dev.vars` 讀取，worker 會從 `OAUTH_KV` 的 `channel:<service>-<id>` 記錄解析。

`bun test` 會跳過 E2E、integration 與 CLI 測試（見 `bunfig.toml`），需要另外執行：

```bash
bun run test:e2e
(cd cli && bun test)
bun run test:integration:build && bun run test:integration
TEST_BASE_URL=https://dovecote.example.com bun run test:e2e:remote
```

沒有設定 `TEST_BASE_URL` 時，E2E 測試透過 `app.fetch()` 在 process 內執行。設定之後會發出真正的 HTTP 請求，並跳過需要客製 in-process 環境的案例。若要一併斷言部署暴露哪些頻道，加上 `TEST_EXPECTED_CHANNELS='telegram-default,discord-ops'`。

## 安全性

- **OAuth 2.1 + PKCE**：`/authorize` 對沒有 S256 `code_challenge` 的請求一律回 `400 invalid_request`，所以沒有 PKCE 就拿不到 authorization code；plain 會被拒絕。
- **不開放動態客戶端註冊**：沒有 `/register` 端點，授權伺服器 metadata 也不宣稱有。URL 形式的 client ID 只接受 Claude.ai 與 Claude Code 這兩份 Claude 的 client metadata document，其他 URL 形式的 client ID 在被抓取之前就會被拒絕。其餘客戶端由 operator 透過 `/admin/bootstrap-client` 配置，這個端點在 `ENABLE_CLIENT_BOOTSTRAP=1` 之前保持關閉。
- **貼 token 授權**：`/authorize` 只接受 POST 的 `dvct_*` token。因為不存在 cookie 這類環境憑證，token 本身就是防偽 secret，提交次數也依 IP 限制。
- **雜湊儲存的 API token**：`dvct_*` token 以 `HMAC_PEPPER` 為金鑰做 HMAC-SHA256 雜湊後儲存，效期上限 90 天。
- **速率限制**：admin 端點每個 IP 每 60 秒限 5 次。token、notify、GitHub OIDC 與 authorize 端點各有自己的每 IP 限制。Cloudflare OIDC 端點改成依 Worker 計次，因為從其他 zone 呼叫的 Worker 全都共用同一個 IP。
- **稽核軌跡**：授權、特權操作與每一次發送都會記錄到 KV，保留 90 天，同時輸出成 console log，可在 Workers Logs（每個環境都已啟用）查詢。每次發送都會寫一筆 `notify.send` 記錄，載明 `dvct_*` token 的 id 與 label。
- **防點擊劫持標頭**：`/authorize` 回傳 `Content-Security-Policy: frame-ancestors 'none'` 與 `X-Frame-Options: DENY`。
- **Scope**：`dovecote:notify` 用來發送通知。簽發或撤銷 token、列出或續期其他使用者的 token，都需要 `dovecote:admin`。

### 漏洞通報

請透過 [GitHub Security Advisories](https://github.com/musingfox/dovecote/security/advisories/new) 私下回報安全漏洞，請勿開立公開 issue 討論安全問題。

## License

MIT
