import { test, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMain } from "../../src/main.ts";
import { ExitCode } from "../../src/exit-codes.ts";
import { writeConfig, readConfig } from "../../src/config.ts";

/**
 * Revoking must hit the token the user actually holds. With <14d left, an
 * auto-renew first would replace that token and leave the new one valid.
 * Ordinary requests keep auto-renewing.
 */

const NOW = 1_700_000_000_000;
const DAY = 86400 * 1000;

let tmpDir: string;
let cfgPath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(join(tmpdir(), "dovecote-revoke-"));
  cfgPath = join(tmpDir, "config.json");
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        {
          tokenId: "tid_old",
          token: "dvct_old",
          userId: "operator",
          scopes: ["dovecote:admin"],
          expiresAt: NOW + 5 * DAY,
        },
      ],
    },
    cfgPath
  );
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

interface Call {
  method: string;
  url: string;
  auth: string | undefined;
}

function recordingFetch(calls: Call[], reply: (call: Call) => Response): typeof fetch {
  return (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: init?.headers?.Authorization,
    };
    calls.push(call);
    if (url.endsWith("/renew")) {
      return new Response(
        JSON.stringify({
          token: "dvct_NEW",
          tokenId: "tid_new",
          userId: "operator",
          scopes: ["dovecote:admin"],
          expiresAt: NOW + 90 * DAY,
        }),
        { status: 201 }
      );
    }
    return reply(call);
  }) as typeof fetch;
}

const revokedJson = (tokenId: string, revoked: boolean) =>
  new Response(JSON.stringify({ revoked, tokenId, notice: "" }), { status: 200 });

async function run(argv: string[], fetchImpl: typeof fetch) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMain({
    argv,
    env: { HOME: "/no" },
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    configPath: cfgPath,
    fetchImpl,
    now: () => NOW,
  });
  return { code, out: out.join(""), err: err.join("") };
}

test("auth logout with 5d left: no /renew, DELETE uses the original token", async () => {
  const calls: Call[] = [];
  const { code, out } = await run(
    ["auth", "logout"],
    recordingFetch(calls, () => revokedJson("tid_old", true))
  );
  expect(calls.some((c) => c.url.endsWith("/renew"))).toBe(false);
  expect(calls).toEqual([
    { method: "DELETE", url: "https://srv/v1/tokens/tid_old", auth: "Bearer dvct_old" },
  ]);
  expect(code).toBe(ExitCode.OK);
  expect(out).toContain("Logged out.");
  expect(await readConfig(cfgPath)).toBeNull();
});

test("tokens revoke own id with 5d left: no /renew, DELETE uses the original token", async () => {
  const calls: Call[] = [];
  const { code, out } = await run(
    ["tokens", "revoke", "tid_old"],
    recordingFetch(calls, () => revokedJson("tid_old", true))
  );
  expect(calls.some((c) => c.url.endsWith("/renew"))).toBe(false);
  expect(calls).toEqual([
    { method: "DELETE", url: "https://srv/v1/tokens/tid_old", auth: "Bearer dvct_old" },
  ]);
  expect(code).toBe(ExitCode.OK);
  expect(out).toContain("Revoked tokenId=tid_old");
  expect(await readConfig(cfgPath)).toBeNull();
});

test("tokens revoke another id with 5d left: no /renew either", async () => {
  const calls: Call[] = [];
  const { code } = await run(
    ["tokens", "revoke", "tid_other"],
    recordingFetch(calls, () => revokedJson("tid_other", true))
  );
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "DELETE https://srv/v1/tokens/tid_other",
  ]);
  expect(code).toBe(ExitCode.OK);
  expect((await readConfig(cfgPath))?.tokens[0]?.tokenId).toBe("tid_old");
});

test("auth logout when the server no longer knows the token (revoked:false): still success by design", async () => {
  const calls: Call[] = [];
  const { code, out } = await run(
    ["auth", "logout"],
    recordingFetch(calls, () => revokedJson("tid_old", false))
  );
  expect(calls.some((c) => c.url.endsWith("/renew"))).toBe(false);
  expect(code).toBe(ExitCode.OK);
  expect(out).toContain("Logged out.");
  expect(await readConfig(cfgPath)).toBeNull();
});

test("regression: tokens list --remote with 5d left still auto-renews first", async () => {
  const calls: Call[] = [];
  const { code } = await run(
    ["tokens", "list", "--remote"],
    recordingFetch(calls, () => new Response(JSON.stringify({ tokens: [] }), { status: 200 }))
  );
  expect(calls[0]).toMatchObject({
    method: "POST",
    url: "https://srv/v1/tokens/tid_old/renew",
    auth: "Bearer dvct_old",
  });
  expect(calls[1]!.auth).toBe("Bearer dvct_NEW");
  expect(code).toBe(ExitCode.OK);
  expect((await readConfig(cfgPath))?.tokens[0]?.tokenId).toBe("tid_new");
});

test("regression: notify with 5d left still auto-renews first", async () => {
  const calls: Call[] = [];
  await run(
    ["notify", "ops", "--text", "hi"],
    recordingFetch(calls, () => new Response(JSON.stringify({ messageId: "m_1" }), { status: 200 }))
  );
  expect(calls[0]!.url).toBe("https://srv/v1/tokens/tid_old/renew");
  expect(calls[1]!.auth).toBe("Bearer dvct_NEW");
});
