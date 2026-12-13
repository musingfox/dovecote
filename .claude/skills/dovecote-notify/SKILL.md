---
name: dovecote-notify
description: Send a notification to one of the user's Telegram / Discord channels through their self-hosted dovecote worker. Use whenever the user asks to "notify", "send to Telegram/Discord/ops", "ping a channel", "alert me when X finishes", or when a long-running task you're driving completes and the user asked to be told. Prefers the dovecote MCP connector (OAuth, no local token); falls back to the `dovecote` CLI only where no connector is attached.
---

# dovecote-notify

Send a notification to one of the user's channels. The dovecote MCP server exposes two tools, `list_channels` and `send_notification`. Its OAuth sign-in is handled by the Claude client, so this skill holds no token.

## When to invoke

- The user says "notify me", "send to X", "通知", "ping ops", "alert", "提醒我" or "傳到 telegram".
- A long-running task you're driving finishes and the user asked to be notified.
- Reporting a CI, deploy or build outcome to a channel the user set up.

Do not notify on every intermediate step, without the user's intent, or for inter-agent messaging. It is a human notification channel.

## Step 1 — Find the connector

Look for the dovecote MCP tools. Their prefix depends on how the server was attached: `mcp__claude_ai_dovecote__*` for the claude.ai connector, `mcp__dovecote__*` for `claude mcp add dovecote …`.

- Tools present: go on to Step 2.
- Only an `authenticate` tool present: the sign-in lapsed (the bound `dvct_*` token was revoked or expired). Call it, give the user the URL, and have them paste a `dvct_*` token on the `/authorize` page. Do not send until the tools appear.
- No dovecote server at all: use the CLI fallback below.

## Step 2 — Pick a channel

Call `list_channels`. Ids have the form `<service>-<instance>`, e.g. `telegram-ops`.

- The user named one: use it.
- The user said only "Telegram" or "Discord": use the matching `telegram-*` / `discord-*`; ask if there are several.
- The user said only "notify me": use the first `telegram-*` and say which one you chose.

## Step 3 — Send

Call `send_notification` with `{ channel, content }`. `content` needs at least one of:

- `text`: a plain string; newlines are kept.
- `embed`: Discord-embed shape (`title`, `description`, `url`, `color`, `fields: [{name, value, inline?}]`, `footer`, …). `color` is an integer (`0x36a64f` = `3581519`), not a hex string. Telegram renders it as HTML.
- `attachment`: `{ filename, data, contentType? }` with `data` base64-encoded.

Success returns `{"channel": …, "messageId": …}`.

## Errors

| Tool result | Cause | Recovery |
|---|---|---|
| `Failed to send to <id>: Unknown channel` | Wrong channel id | Re-run `list_channels` |
| `Failed to send to <id>: <provider reason>` | Telegram or Discord refused the send | Tell the user to check the bot is still in the chat, or that the Discord webhook still exists |
| `Forbidden: missing scope dovecote:notify` | The bound token lacks the scope | Tell the user to reconnect with a token that has `dovecote:notify` |
| Tools vanish, only `authenticate` left | Token revoked or expired | Step 1 re-auth |

Do not retry in a loop: retry once at most, and only after a provider `HTTP 429`.

## CLI fallback (headless: CI, cron, a shell with no connector)

Requires `command -v dovecote` and `~/.config/dovecote/config.json`; if either is missing, tell the user to run `bun run setup` in the dovecote repo.

```bash
dovecote channels list
dovecote notify <channel-id> --text "<message>"
some-command | dovecote notify <channel-id> --stdin
```

Exit 4 means unknown channel, 7 a provider refusal, 9 an expired token (re-mint with `bun run setup -- --env <env> --resume`). Never print `config.json`, and do not call `/v1/notify` with curl.
