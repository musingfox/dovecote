import { test, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMain } from "../../src/main.ts";
import { runAuthLogin } from "../../src/commands/auth/login.ts";
import { ExitCode } from "../../src/exit-codes.ts";
import { writeConfig } from "../../src/config.ts";

/**
 * --timeout is a global flag: every command that sends a request must give up
 * after that many ms and exit through the existing timeout path (UPSTREAM, 7).
 * The fake fetch never answers; it only rejects when its signal aborts, as a
 * real fetch does. Each run is capped at 2s so a regression fails fast
 * instead of waiting out the 30s default.
 */

let tmpDir: string;
let cfgPath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(join(tmpdir(), "dovecote-timeout-"));
  cfgPath = join(tmpDir, "config.json");
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        {
          tokenId: "tid_a",
          token: "dvct_a",
          userId: "operator",
          scopes: ["dovecote:admin"],
          // Far from expiry so auto-renew (fixed 30s timer) is not triggered.
          expiresAt: Date.now() + 365 * 86400 * 1000,
        },
      ],
    },
    cfgPath
  );
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const hangingFetch = (() =>
  (async (_input: any, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    })) as typeof fetch)();

const CAP_MS = 2000;

async function withCap<T>(p: Promise<T>): Promise<T | "capped"> {
  let timer: ReturnType<typeof setTimeout>;
  const cap = new Promise<"capped">((r) => {
    timer = setTimeout(() => r("capped"), CAP_MS);
  });
  try {
    return await Promise.race([p, cap]);
  } finally {
    clearTimeout(timer!);
  }
}

const COMMANDS: { name: string; argv: string[] }[] = [
  { name: "notify", argv: ["notify", "ops", "--text", "hi", "--retry", "1"] },
  { name: "channels list", argv: ["channels", "list"] },
  { name: "channels test", argv: ["channels", "test", "ops"] },
  { name: "tokens create", argv: ["tokens", "create", "--scope", "dovecote:notify"] },
  { name: "tokens revoke", argv: ["tokens", "revoke", "tid_a"] },
  { name: "tokens list --remote", argv: ["tokens", "list", "--remote"] },
  { name: "ping", argv: ["ping"] },
  { name: "auth whoami", argv: ["auth", "whoami"] },
  { name: "auth logout", argv: ["auth", "logout"] },
];

for (const cmd of COMMANDS) {
  test(`${cmd.name}: --timeout 50 exits ${ExitCode.UPSTREAM} within 2s`, async () => {
    const err: string[] = [];
    const started = Date.now();
    const code = await withCap(
      runMain({
        argv: [...cmd.argv, "--timeout", "50"],
        env: { HOME: "/no/such" },
        stdout: () => {},
        stderr: (s) => err.push(s),
        configPath: cfgPath,
        fetchImpl: hangingFetch,
      })
    );
    expect(code).toBe(ExitCode.UPSTREAM);
    expect(Date.now() - started).toBeLessThan(CAP_MS);
  });
}

test("auth login: --timeout 50 exits UPSTREAM within 2s", async () => {
  const err: string[] = [];
  const code = await withCap(
    runAuthLogin(
      {
        argv: [],
        globalFlags: { timeout: 50 } as any,
        env: { HOME: "/no" },
        stdout: () => {},
        stderr: (s) => err.push(s),
        configPath: cfgPath,
        fetchImpl: hangingFetch,
      },
      { readStdin: async () => "dvct_pasted\n", isTTY: false }
    ).catch((e) => e.code as number)
  );
  expect(code).toBe(ExitCode.UPSTREAM);
});
