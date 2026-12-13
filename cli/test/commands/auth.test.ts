import { test, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMain } from "../../src/main.ts";
import { CliError, ExitCode } from "../../src/exit-codes.ts";
import { readConfig, writeConfig } from "../../src/config.ts";
import { runAuthLogin } from "../../src/commands/auth/login.ts";


let tmpDir: string;
let cfgPath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(join(tmpdir(), "dovecote-auth-"));
  cfgPath = join(tmpDir, "config.json");
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function makeFetch(handler: (url: string, init?: RequestInit) => Response): typeof fetch {
  return (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

function whoamiOk(): Response {
  return new Response(
    JSON.stringify({ userId: "operator", tokenId: "tid_x", scopes: ["dovecote:admin"], expiresAt: Date.now() + 86_400_000 }),
    { status: 200 }
  );
}

test("auth login: config dir read-only → exit 8", async () => {
  // Make a sub-dir read-only, then point cfgPath under it so mkdir fails EACCES.
  const lockedDir = join(tmpDir, "locked");
  await fs.mkdir(lockedDir, { recursive: true });
  await fs.chmod(lockedDir, 0o500);
  const lockedCfg = join(lockedDir, "child", "config.json");
  try {
    const exit = await runAuthLogin(
      {
        argv: ["--server-url", "https://srv"],
        globalFlags: { json: false, quiet: false, verbose: false },
        env: {},
        stdout: () => {},
        stderr: () => {},
        configPath: lockedCfg,
        fetchImpl: makeFetch(() => whoamiOk()),
      },
      { readStdin: async () => "dvct_x" }
    );
    expect(exit).toBe(ExitCode.FS_WRITE);
  } catch (e: any) {
    expect(e.code).toBe(ExitCode.FS_WRITE);
  } finally {
    // Restore so afterEach can clean up.
    try {
      await fs.chmod(lockedDir, 0o700);
    } catch {}
  }
});

test("auth login: --help offers only the pasted-token login", async () => {
  const out: string[] = [];
  let fetchCalls = 0;
  const exit = await runAuthLogin({
    argv: ["--help"],
    globalFlags: { json: false, quiet: false, verbose: false },
    env: {},
    stdout: (s) => out.push(s),
    stderr: () => {},
    configPath: cfgPath,
    fetchImpl: makeFetch(() => {
      fetchCalls++;
      throw new Error("fetch should not be called for auth login help");
    }),
  });

  expect(exit).toBe(ExitCode.OK);
  const help = out.join("");
  expect(help).toContain("--token");
  expect(help).not.toContain("--client-id");
  expect(help).not.toContain("--no-browser");
  expect(fetchCalls).toBe(0);
});

test("auth login: a removed browser-flow flag is a usage error", async () => {
  const err: string[] = [];
  const code = await runMain({
    argv: ["auth", "login", "--no-browser"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: (s) => err.push(s),
    configPath: cfgPath,
  });
  expect(code).toBe(ExitCode.USAGE);
  expect(err.join("")).toMatch(/unknown option/i);
});

test("auth logout: clears config when revoke 200", async () => {
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        {
          tokenId: "tid_a",
          token: "dvct_a",
          userId: "operator",
          scopes: ["dovecote:notify"],
          expiresAt: Date.now() + 90 * 86400 * 1000,
        },
      ],
    },
    cfgPath
  );
  const code = await runMain({
    argv: ["auth", "logout"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: () => {},
    configPath: cfgPath,
    fetchImpl: makeFetch(() =>
      new Response(
        JSON.stringify({ revoked: true, tokenId: "tid_a", notice: "" }),
        { status: 200 }
      )
    ),
  });
  expect(code).toBe(ExitCode.OK);
  expect(await readConfig(cfgPath)).toBeNull();
});

test("auth logout: no config → exit 3", async () => {
  const missing = join(tmpDir, "absent.json");
  const code = await runMain({
    argv: ["auth", "logout"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: () => {},
    configPath: missing,
  });
  expect(code).toBe(ExitCode.NO_CONFIG);
});

test("auth logout: server 5xx still clears config locally, exit 7", async () => {
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        { tokenId: "tid_a", token: "dvct_a", userId: "operator", scopes: ["dovecote:notify"], expiresAt: Date.now() + 90 * 86400 * 1000 },
      ],
    },
    cfgPath
  );
  const code = await runMain({
    argv: ["auth", "logout"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: () => {},
    configPath: cfgPath,
    fetchImpl: makeFetch(() => new Response("oops", { status: 500 })),
  });
  expect(code).toBe(ExitCode.UPSTREAM);
  expect(await readConfig(cfgPath)).toBeNull();
});

test("auth logout: notify-only token refused 403 → clears config, says token is still live, exit 0", async () => {
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        { tokenId: "tid_a", token: "dvct_a", userId: "operator", scopes: ["dovecote:notify"], expiresAt: Date.now() + 90 * 86400 * 1000 },
      ],
    },
    cfgPath
  );
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMain({
    argv: ["auth", "logout"],
    env: { HOME: "/no" },
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    configPath: cfgPath,
    fetchImpl: makeFetch(() =>
      new Response(
        JSON.stringify({ error: "forbidden", error_description: "Missing scope: dovecote:admin" }),
        { status: 403 }
      )
    ),
  });
  expect(code).toBe(ExitCode.OK);
  expect(await readConfig(cfgPath)).toBeNull();
  expect(out.join("")).not.toContain("Logged out.");
  expect(err.join("")).toContain("not revoked");
  expect(err.join("")).toContain("stays valid on the server");
});

test("auth whoami: prints config + health info, exit 0", async () => {
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        { tokenId: "tid_a", token: "dvct_a", userId: "alice@example.com", scopes: ["dovecote:admin"], expiresAt: Date.now() + 90 * 86400 * 1000 },
      ],
    },
    cfgPath
  );
  const out: string[] = [];
  const { CLI_VERSION } = await import("../../src/version.ts");
  const code = await runMain({
    argv: ["auth", "whoami"],
    env: { HOME: "/no" },
    stdout: (s) => out.push(s),
    stderr: () => {},
    configPath: cfgPath,
    fetchImpl: makeFetch(() =>
      new Response(
        JSON.stringify({ status: "ok", minClientVersion: CLI_VERSION }),
        { status: 200 }
      )
    ),
  });
  expect(code).toBe(ExitCode.OK);
  // Reads from LocalToken.userId, not a hardcode.
  expect(out.join("")).toContain("alice@example.com");
  expect(out.join("")).not.toContain("userId=operator");
});

test("auth whoami: outdated config (missing userId) → exit 3 with schema notice", async () => {
  // Write a legacy-style config file without userId.
  await fs.writeFile(
    cfgPath,
    JSON.stringify({
      serverUrl: "https://srv",
      tokens: [
        {
          tokenId: "tid_legacy",
          token: "dvct_legacy",
          scopes: ["dovecote:admin"],
          expiresAt: Date.now() + 90 * 86400 * 1000,
        },
      ],
    }),
    "utf-8"
  );
  const err: string[] = [];
  const code = await runMain({
    argv: ["auth", "whoami"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: (s) => err.push(s),
    configPath: cfgPath,
  });
  expect(code).toBe(ExitCode.NO_CONFIG);
  expect(err.join("")).toContain("schema outdated");
});

test("auth whoami: no config → exit 3", async () => {
  const missing = join(tmpDir, "absent.json");
  const code = await runMain({
    argv: ["auth", "whoami"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: () => {},
    configPath: missing,
  });
  expect(code).toBe(ExitCode.NO_CONFIG);
});

test("auth whoami: client behind minClientVersion → exit 10", async () => {
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        { tokenId: "tid_a", token: "dvct_a", userId: "operator", scopes: ["dovecote:admin"], expiresAt: Date.now() + 90 * 86400 * 1000 },
      ],
    },
    cfgPath
  );
  const code = await runMain({
    argv: ["auth", "whoami"],
    env: { HOME: "/no" },
    stdout: () => {},
    stderr: () => {},
    configPath: cfgPath,
    fetchImpl: makeFetch(() =>
      new Response(
        JSON.stringify({ status: "ok", minClientVersion: "999.0.0" }),
        { status: 200 }
      )
    ),
  });
  expect(code).toBe(ExitCode.CLIENT_BEHIND);
});
