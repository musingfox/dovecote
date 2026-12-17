#!/usr/bin/env bun
/**
 * dovecote setup wizard
 *
 * Interactive walkthrough for first-time deployment + user seeding +
 * minting a personal dvct_* CLI token. Targets the staging or production env defined
 * in cloudflare.config.ts. Each step prints what it's about to do and lets you
 * skip / re-run.
 *
 * Usage:
 *   bun run setup
 *   bun run setup -- --env staging   # default
 *   bun run setup -- --env production
 *   bun run setup -- --resume        # skip checks that are already satisfied
 */

import { randomBytes } from "node:crypto";
import { DEFAULT_SCOPES } from "./wizard-defaults.js";
import { makeCfKv, resolveWorkerTarget, type CfKv } from "./lib/cf-kv.js";
import { issueToken, KVWriteError } from "../src/auth/api-token.js";
import { discordAdapter } from "../src/channels/discord.js";
import { telegramAdapter } from "../src/channels/telegram.js";
import {
  CHANNEL_KEY_PREFIX,
  channelKey,
  serializeChannelRecord,
} from "../src/channels/utils.js";
import type { Env } from "../src/types.js";
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr, env, argv, exit } from "node:process";
import {
  writeFileSync,
  mkdirSync,
  chmodSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

// ---------- arg parsing ----------

const args = argv.slice(2);
function flag(name: string, def: string | boolean = ""): string | boolean {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return def;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return true;
  return next;
}

const envName = (flag("env", "staging") as string) || "staging";
const resume = flag("resume", false) as boolean;

if (envName !== "staging" && envName !== "production") {
  stderr.write(`✘ --env must be 'staging' or 'production' (got: ${envName})\n`);
  exit(1);
}

// ---------- IO helpers ----------

// Created on first prompt, not at import: this module exports the channel
// helpers for tests, and an eager readline interface would hold stdin open.
let rlInstance: ReturnType<typeof createInterface> | null = null;

function rl(): ReturnType<typeof createInterface> {
  rlInstance ??= createInterface({ input: stdin, output: stdout });
  return rlInstance;
}

function closeRl(): void {
  rlInstance?.close();
  rlInstance = null;
}

async function ask(prompt: string, def?: string): Promise<string> {
  const suffix = def !== undefined ? ` [${def}]` : "";
  const ans = await rl().question(`${prompt}${suffix} `);
  return ans.trim() || def || "";
}

async function askSecret(prompt: string): Promise<string> {
  // Best-effort: disable echo via raw mode on TTY; readline reveals it
  // anyway. Acceptable for a local wizard the user is driving themselves.
  const ans = await rl().question(`${prompt} `);
  return ans.trim();
}

async function askYesNo(prompt: string, def = true): Promise<boolean> {
  const tag = def ? "[Y/n]" : "[y/N]";
  const ans = (await rl().question(`${prompt} ${tag} `)).trim().toLowerCase();
  if (ans === "") return def;
  return ans === "y" || ans === "yes";
}

function header(n: number, total: number, title: string): void {
  stdout.write(`\n━━ [${n}/${total}] ${title} ━━\n`);
}

function info(msg: string): void {
  stdout.write(`  ${msg}\n`);
}

function ok(msg: string): void {
  stdout.write(`  ✓ ${msg}\n`);
}

function warn(msg: string): void {
  stdout.write(`  ⚠ ${msg}\n`);
}

function fail(msg: string): never {
  stderr.write(`  ✘ ${msg}\n`);
  closeRl();
  exit(1);
}

// ---------- state persistence ----------

function statePath(envName: string): string {
  return join(homedir(), ".dovecote", `state-${envName}.json`);
}

interface WizardState {
  envName: string;
  serverUrl?: string;
  username?: string;
  channelIds?: string[];
  lastUpdated?: string;
}

function loadState(envName: string): WizardState {
  const p = statePath(envName);
  if (!existsSync(p)) return { envName };
  try {
    return JSON.parse(readFileSync(p, "utf8")) as WizardState;
  } catch {
    return { envName };
  }
}

function saveState(envName: string, patch: Partial<WizardState>): void {
  const p = statePath(envName);
  mkdirSync(dirname(p), { recursive: true });
  const merged = {
    ...loadState(envName),
    ...patch,
    envName,
    lastUpdated: new Date().toISOString(),
  };
  writeFileSync(p, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
}

// ---------- cf shell helpers ----------

function cf(
  args: string[],
  opts: { capture?: boolean; stdin?: string } = {}
): { code: number; stdout: string; stderr: string } {
  const res = spawnSync("cf", args, {
    stdio: opts.capture
      ? ["pipe", "pipe", "pipe"]
      : ["inherit", "inherit", "inherit"],
    input: opts.stdin,
    encoding: "utf8",
  });
  return {
    code: res.status ?? -1,
    stdout: (res.stdout as string) ?? "",
    stderr: (res.stderr as string) ?? "",
  };
}

// ---------- secret generation ----------

function genSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64");
}

// ---------- step implementations ----------

async function step0_prereqs(): Promise<void> {
  header(0, 9, "Prerequisites");

  // bun
  const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (bun.status !== 0) fail("`bun` not on PATH — install from https://bun.sh");
  const bunVer = (bun.stdout || "").trim();
  ok(`bun ${bunVer}`);

  // cf
  const cfVersion = spawnSync("cf", ["--version"], { encoding: "utf8" });
  if (cfVersion.status !== 0)
    fail("`cf` not on PATH — run `bun install` to get the dev dependency");
  ok(`cf ${((cfVersion.stdout || "").split("\n")[0] ?? "").trim()}`);

  // jq (optional — only the verify-from-stdout path uses it)
  const jq = spawnSync("jq", ["--version"], { encoding: "utf8" });
  if (jq.status === 0) {
    ok(`jq ${(jq.stdout || "").trim()}`);
  } else {
    warn(
      "jq not on PATH — optional (for manual JSON parsing)"
    );
  }
}

async function step1_authCheck(): Promise<void> {
  header(1, 9, "Cloudflare authentication");
  const r = cf(["auth", "whoami"], { capture: true });
  let whoami: { authenticated?: boolean; email?: string } = {};
  try {
    whoami = JSON.parse(r.stdout);
  } catch {
    // non-JSON output means whoami itself failed; handled below
  }
  if (r.code !== 0 || whoami.authenticated !== true) {
    info(
      "cf is not authenticated. Two options:\n" +
        "    A) run `cf auth login` in another terminal (opens browser), then re-run this wizard.\n" +
        "    B) set CLOUDFLARE_API_TOKEN env var to a token with Workers + KV edit permissions."
    );
    fail(`Authenticate cf and re-run. ${r.stderr.trim()}`.trim());
  }
  ok(`cf authenticated${whoami.email ? ` (${whoami.email})` : ""}`);
}

interface SecretPlan {
  name: string;
  value: string;
  source: "generated" | "existing" | "user";
}

async function step2_secrets(): Promise<SecretPlan[]> {
  header(2, 9, `Generate + push secrets to dovecote (${envName})`);

  const { name: workerName } = await resolveWorkerTarget(envName);
  const existing = cf(["workers", "secrets", "list", "--worker", workerName], {
    capture: true,
  });
  const existingNames = new Set<string>();
  if (existing.code === 0) {
    try {
      const parsed = JSON.parse(existing.stdout);
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (row && typeof row.name === "string") existingNames.add(row.name);
        }
      }
    } catch {
      // a non-JSON listing means no names to compare; treat every secret as unset
    }
  }

  const required = [
    "HMAC_PEPPER",
    "ADMIN_REVOKE_TOKEN",
  ];

  const plan: SecretPlan[] = [];
  for (const name of required) {
    if (existingNames.has(name)) {
      if (resume) {
        info(`${name} already set — skipping (--resume)`);
        plan.push({ name, value: "", source: "existing" });
        continue;
      }
      const replace = await askYesNo(
        `  ${name} already exists on ${envName}. Replace?`,
        false
      );
      if (!replace) {
        plan.push({ name, value: "", source: "existing" });
        continue;
      }
    }
    const value = genSecret(32);
    plan.push({ name, value, source: "generated" });
    ok(`generated ${name} (32 random bytes, base64)`);
  }

  const toPush = plan.filter((p) => p.source === "generated");
  if (toPush.length === 0) {
    ok("nothing to push (all required secrets already present)");
    return plan;
  }

  // Persist generated secrets to a local file BEFORE pushing — if the cf
  // push fails, the user still has the values on disk to retry with.
  const secretsFile = join(homedir(), ".dovecote", `secrets-${envName}.txt`);
  mkdirSync(dirname(secretsFile), { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    `# dovecote ${envName} secrets — generated ${ts}`,
    `# IMPORTANT`,
    `#   1. Move these into your password manager (1Password / Bitwarden / etc.).`,
    `#   2. Delete this file after copying — it's plaintext on your disk.`,
    `#   3. HMAC_PEPPER is UNRECOVERABLE. Losing it invalidates every dvct_* token`,
    `#      ever issued by this worker; rotating it requires re-issuing all CLI tokens.`,
    ``,
  ];
  for (const p of toPush) lines.push(`${p.name}=${p.value}`);
  writeFileSync(secretsFile, lines.join("\n") + "\n", { mode: 0o600 });
  ok(`wrote ${secretsFile} (mode 0600) — copy to password manager, then delete`);

  info(`pushing ${toPush.length} secret(s) via cf workers secrets bulk-edit...`);
  const secrets: Record<string, { type: "secret_text"; text: string }> = {};
  for (const p of toPush) secrets[p.name] = { type: "secret_text", text: p.value };

  // The body goes on stdin so the values never reach argv or a temp file.
  // bulk-edit deploys a new version with the secrets at once.
  const r = cf(
    ["workers", "secrets", "bulk-edit", "--worker", workerName, "--file", "/dev/stdin"],
    { capture: true, stdin: JSON.stringify({ secrets }) }
  );
  if (r.code !== 0) {
    stderr.write(r.stderr);
    fail("cf workers secrets bulk-edit failed");
  }
  ok(`pushed ${toPush.length} secret(s) to ${envName}`);
  return plan;
}

// ---------- channel provisioning (SetupWizardWritesChannelToKv) ----------

/** Answers the channel step collected from the operator, before validation. */
export interface ChannelAnswers {
  telegram?: { id: string; botToken: string; chatId: string };
  discord?: { id: string; webhookUrl: string };
}

export interface ChannelWrite {
  key: string;
  value: string;
}

/** Shown when the operator skips the channel step — names no env var (D3). */
export const CHANNEL_SKIP_WARNING =
  "skipped channel config — `dovecote notify` will return no_channels until you " +
  "add one with `bun run channel:add -- --env <env>`.";

/**
 * Turn the collected answers into the canonical KV records to write. Ids are
 * lowercased here (D-M7) and each record is validated with the production
 * `parseRecord`; a service that fails validation is reported through `onWarn`
 * and skipped rather than aborting the wizard.
 */
export function collectChannelRecords(
  answers: ChannelAnswers,
  onWarn?: (message: string) => void
): ChannelWrite[] {
  const writes: ChannelWrite[] = [];

  if (answers.telegram) {
    const id = answers.telegram.id.toLowerCase();
    const parsed = telegramAdapter.parseRecord({ ...answers.telegram, service: "telegram", id });
    if (!parsed.ok) {
      onWarn?.(`telegram: ${parsed.error} — skipping telegram`);
    } else {
      writes.push({
        key: channelKey("telegram", parsed.config.id),
        value: serializeChannelRecord("telegram", parsed.config),
      });
    }
  }

  if (answers.discord) {
    const id = answers.discord.id.toLowerCase();
    const parsed = discordAdapter.parseRecord({ ...answers.discord, service: "discord", id });
    if (!parsed.ok) {
      onWarn?.(`discord: ${parsed.error} — skipping discord`);
    } else {
      writes.push({
        key: channelKey("discord", parsed.config.id),
        value: serializeChannelRecord("discord", parsed.config),
      });
    }
  }

  return writes;
}

/**
 * Write one KV record per configured channel and return the composed channel
 * ids (`telegram-ops`, ...). No worker secret is touched.
 */
export async function provisionChannels(
  writes: ChannelWrite[],
  kv: CfKv
): Promise<string[]> {
  const channelIds: string[] = [];
  for (const write of writes) {
    await kv.put(write.key, write.value);
    channelIds.push(write.key.slice(CHANNEL_KEY_PREFIX.length));
  }
  return channelIds;
}

async function step3_channel(): Promise<string[]> {
  header(3, 9, "Configure at least one notification channel");
  const choice = (
    await ask(
      "  Channel? [telegram / discord / both / skip]",
      "telegram"
    )
  ).toLowerCase();

  if (choice === "skip") {
    warn(CHANNEL_SKIP_WARNING);
    return [];
  }

  const answers: ChannelAnswers = {};

  if (choice === "telegram" || choice === "both") {
    info(
      "Telegram setup: Talk to @BotFather → /newbot → copy token; message your bot once → call getUpdates → copy chat_id"
    );
    const id = (await ask("    instance id (label)", "ops")) || "ops";
    const botToken = await askSecret("    bot token:");
    const chatId = await ask("    chat id:");
    if (!botToken || !chatId) {
      warn("missing bot token or chat id — skipping telegram");
    } else {
      answers.telegram = { id, botToken, chatId };
    }
  }

  if (choice === "discord" || choice === "both") {
    info(
      "Discord setup: channel → integrations → webhook → copy URL"
    );
    const id = (await ask("    instance id (label)", "ops")) || "ops";
    const webhookUrl = await askSecret("    webhook url:");
    if (!webhookUrl) {
      warn("missing webhook url — skipping discord");
    } else {
      answers.discord = { id, webhookUrl };
    }
  }

  const writes = collectChannelRecords(answers, warn);
  if (writes.length === 0) {
    warn("no channel configured — you can re-run the wizard later.");
    return [];
  }

  const kv = makeCfKv(
    envName,
    (args, stdin) => cf(args, { capture: true, stdin }),
    (key) => info(`writing ${key}`)
  );

  let channelIds: string[];
  try {
    channelIds = await provisionChannels(writes, kv);
  } catch (e) {
    return fail(`writing channel record to KV failed: ${(e as Error).message}`);
  }
  for (const id of channelIds) ok(`${CHANNEL_KEY_PREFIX}${id} written`);

  saveState(envName, { channelIds });
  return channelIds;
}

function normalizeServerUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  // Accept bare host (`dovecote-staging.<sub>.workers.dev`) by adding scheme.
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  // Strip trailing slash for consistency.
  if (s.endsWith("/")) s = s.slice(0, -1);
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function askUrl(prompt: string): Promise<string> {
  while (true) {
    const raw = await ask(prompt);
    const normalized = normalizeServerUrl(raw);
    if (normalized) return normalized;
    warn(`'${raw}' is not a valid URL. Example: https://dovecote-staging.<sub>.workers.dev`);
  }
}

async function step4_deploy(): Promise<string> {
  header(4, 9, `Deploy worker (dovecote-${envName})`);

  if (resume) {
    const prior = loadState(envName).serverUrl;
    if (prior) {
      ok(`reusing serverUrl from state: ${prior}`);
      info(
        `(delete ${statePath(envName)} if you want to re-deploy in --resume mode)`
      );
      return prior;
    }
  }

  const proceed = resume
    ? false
    : await askYesNo("  Run `cf deploy --mode " + envName + "` now?");
  let serverUrl: string;
  if (!proceed) {
    serverUrl = await askUrl(
      "  Deployed worker URL (paste from CF dashboard):"
    );
    saveState(envName, { serverUrl });
    return serverUrl;
  }
  const r = cf(["deploy", "--mode", envName], { capture: true });
  stdout.write(r.stdout);
  if (r.stderr) stderr.write(r.stderr);
  if (r.code !== 0) fail("cf deploy failed");

  const urlMatch = r.stdout.match(/https:\/\/[\w.-]+workers\.dev/);
  if (urlMatch) {
    ok(`deployed: ${urlMatch[0]}`);
    serverUrl = urlMatch[0];
    saveState(envName, { serverUrl });
    return serverUrl;
  }
  warn("could not auto-detect deployed URL from cf deploy output.");
  serverUrl = await askUrl("  Paste the deployed worker URL:");
  saveState(envName, { serverUrl });
  return serverUrl;
}

interface SeedResult {
  username: string;
  pepper: string;
  scopes: string[];
}

async function step5_seedUser(secrets: SecretPlan[]): Promise<SeedResult> {
  header(5, 9, "Seed your first user (OIDC placeholder record — no password)");

  const pepperEntry = secrets.find((s) => s.name === "HMAC_PEPPER");
  let pepper = pepperEntry?.value || "";
  if (!pepper) {
    info(
      "HMAC_PEPPER already existed on the worker (or you skipped regeneration);"
    );
    info(
      "the wizard does not store it. Paste the value you currently have set"
    );
    info("on the worker (must match exactly):");
    pepper = await askSecret("    HMAC_PEPPER:");
    if (!pepper)
      fail(
        "HMAC_PEPPER is required to HMAC-hash the CLI token minted in the next step."
      );
  }

  const priorUsername = loadState(envName).username ?? "nick";
  const username = (await ask("  username", priorUsername)) || priorUsername;
  if (!/^[a-z0-9_-]{1,64}$/.test(username))
    fail("username must match [a-z0-9_-]{1,64}");

  const scopes =
    (
      await ask(
        "  scopes (comma-separated)",
        DEFAULT_SCOPES.join(",")
      )
    ) || DEFAULT_SCOPES.join(",");
  const scopeList = scopes
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const supported = new Set([
    "dovecote:notify",
    "dovecote:admin",
  ]);
  for (const s of scopeList)
    if (!supported.has(s)) fail(`unsupported scope: ${s}`);

  // M8: same shape as resolve-user.ts auto-provision — an `algo:"oidc"`
  // placeholder with empty password material. No password is asked or stored;
  // identity is carried by dvct tokens and OIDC subjects only.
  const record = {
    username,
    algo: "oidc",
    iterations: 0,
    salt: "",
    hash: "",
    scopes: scopeList,
    createdAt: new Date().toISOString(),
  };
  const json = JSON.stringify(record);

  try {
    await makeCfKv(envName, (args, stdin) => cf(args, { capture: true, stdin })).put(
      `user:${username}`,
      json
    );
  } catch (e) {
    fail(`writing user:${username} to KV failed: ${(e as Error).message}`);
  }
  ok(`user:${username} written to OAUTH_KV (env=${envName})`);
  saveState(envName, { username });
  return { username, pepper, scopes: scopeList };
}

async function step6_bootstrap(
  serverUrl: string,
  username: string,
  pepper: string,
  scopes: string[]
): Promise<void> {
  header(6, 9, "Mint personal CLI token (local)");
  if (!pepper) {
    fail("HMAC_PEPPER missing for local mint — re-run step 5 and paste it.");
  }

  // WizardLocalTokenMint (M7): reuse the production issueToken over a
  // cf KV adapter. HMAC + three-key layout stay single-sourced
  // in src/auth/api-token.ts — no local re-implementation to drift.
  const adapter = makeCfKv(
    envName,
    (args, stdin) => cf(args, { capture: true, stdin }),
    (key) => info(`writing ${key}`)
  );
  const mintEnv = { OAUTH_KV: adapter, HMAC_PEPPER: pepper } as unknown as Env;

  let minted;
  try {
    minted = await issueToken(
      { userId: username, scopes, label: "setup-wizard" },
      mintEnv
    );
  } catch (e) {
    if (e instanceof KVWriteError) {
      fail(
        `local mint failed writing to KV: ${e.message}\n` +
          "  Fix cf auth/network and re-run the wizard with --resume; a fresh token will be minted."
      );
    }
    throw e;
  }
  const { token, tokenId, expiresAt } = minted;
  ok(`minted local token ${tokenId} for ${username} (dvct_*, scopes: ${scopes.join(", ")})`);

  // Write CLI config so `dovecote` can use it immediately
  const { homedir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { promises: fsp } = await import("node:fs");
  const cfgPath = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "dovecote", "config.json");
  const cfgDir = dirname(cfgPath);
  await fsp.mkdir(cfgDir, { recursive: true, mode: 0o700 });
  const cliCfg = {
    serverUrl,
    tokens: [
      { tokenId, token, userId: username, scopes, expiresAt, label: "setup-wizard" },
    ],
  };
  const tmp = `${cfgPath}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(cliCfg, null, 2), { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, cfgPath);
  await fsp.chmod(cfgPath, 0o600);
  ok(`Token minted locally and saved to ${cfgPath}`);
}

async function step7_summary(
  serverUrl: string,
  username: string,
  secrets: SecretPlan[]
): Promise<void> {
  header(7, 9, "Save credentials");
  stdout.write(
    "\n  Stash these in your password manager — only shown once:\n\n"
  );
  for (const s of secrets) {
    if (s.source === "generated") {
      stdout.write(`    ${s.name}=${s.value}\n`);
    }
  }
  stdout.write("\n  Shell exports to copy:\n");
  stdout.write(`    export DOVECOTE_SERVER_URL=${serverUrl}\n`);
  stdout.write("\n");
  await askYesNo("  Stored safely?", true);
}

async function step8_nextSteps(
  serverUrl: string,
  username: string
): Promise<void> {
  header(8, 9, "Next: install CLI + verify");
  stdout.write("\n  Local install (macOS arm64 example):\n");
  stdout.write(
    "    curl -L -o dovecote.tar.gz https://github.com/musingfox/dovecote/releases/download/cli-v0.3.1/dovecote-bun-darwin-arm64.tar.gz\n"
  );
  stdout.write("    tar -xzf dovecote.tar.gz && xattr -d com.apple.quarantine ./dovecote\n");
  stdout.write("    sudo mv dovecote /usr/local/bin/\n\n");
  stdout.write(
    "  Token already saved to ~/.config/dovecote/config.json.\n"
  );
  stdout.write(
    "  Run `dovecote ping` to verify, then `dovecote notify <channel> --text \"hello\"`.\n\n"
  );
  stdout.write(`    export DOVECOTE_SERVER_URL=${serverUrl}\n`);
  stdout.write("    dovecote ping\n");
  stdout.write("    dovecote notify ops --text \"hello from setup\"\n\n");
  stdout.write(`    # seeded user: ${username}\n`);
}

async function step9_verify(
  serverUrl: string,
  channelIds: string[] = []
): Promise<void> {
  header(9, 9, "Verify end-to-end");
  info("Running `bun run verify` against the new deployment...");
  const channelArg = channelIds[0] ? ["--", "--channel", channelIds[0]] : [];
  const r = spawnSync(
    "bun",
    ["scripts/verify.ts", ...channelArg],
    {
      stdio: "inherit",
      env: { ...env, DOVECOTE_SERVER_URL: serverUrl },
    }
  );
  if (r.status !== 0) {
    warn("verify reported failures — your setup may be incomplete. See above for hints.");
  } else {
    ok("all checks passed");
  }
}

// ---------- main ----------

async function main(): Promise<void> {
  stdout.write(
    `\ndovecote setup wizard — target env: dovecote-${envName}\n` +
      `Press Ctrl-C to abort at any point; secrets that have already been pushed will survive.\n`
  );

  await step0_prereqs();
  await step1_authCheck();
  const secrets = await step2_secrets();
  const channelIds = await step3_channel();
  const serverUrl = await step4_deploy();
  const seed = await step5_seedUser(secrets);
  await step6_bootstrap(serverUrl, seed.username, seed.pepper, seed.scopes);
  await step7_summary(serverUrl, seed.username, secrets);
  await step8_nextSteps(serverUrl, seed.username);
  await step9_verify(
    serverUrl,
    channelIds.length > 0 ? channelIds : loadState(envName).channelIds ?? []
  );

  closeRl();
  stdout.write("\n  ✓ setup complete\n");
}

// Guarded so the channel helpers above can be imported by tests without the
// wizard running.
if (import.meta.main) {
  main().catch((e) => {
    stderr.write(`\n✘ wizard failed: ${(e as Error).stack || e}\n`);
    closeRl();
    exit(1);
  });
}
