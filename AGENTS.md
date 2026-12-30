# dovecote

- Do not use `Bun.*` in `src/` or `gateway/src/`: both run on Cloudflare Workers. The type checker knows the Bun types, so it will not object; the commit hook in `lefthook.yml` checks `src/` only.
- The commit hook skips the tests when Claude Code commits (`.githooks/hook-guard-pre-commit`). Run `just check` first. It covers the root project only; `.github/workflows/ci.yml` lists the checks for `cli/`, `gateway/`, integration and `openapi.json`.
