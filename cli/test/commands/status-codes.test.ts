import { test, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMain } from "../../src/main.ts";
import { runAuthLogin } from "../../src/commands/auth/login.ts";
import { CliError, ExitCode } from "../../src/exit-codes.ts";
import { writeConfig } from "../../src/config.ts";

/**
 * Table test: every command that sends an HTTP request × the statuses
 * 400 / 401 / 404 / 429 (4xx on /health for ping and whoami). A non-2xx
 * response must never exit 0 or print the command's success message.
 * Exit codes follow cli/src/exit-codes.ts.
 */

let tmpDir: string;
let cfgPath: string;
let cfgBefore: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(join(tmpdir(), "dovecote-status-"));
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
          expiresAt: Date.now() + 90 * 86400 * 1000,
        },
      ],
    },
    cfgPath
  );
  cfgBefore = await fs.readFile(cfgPath, "utf-8");
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

type BodyKind = "json" | "text";

function respond(status: number, kind: BodyKind): Response {
  if (kind === "json") {
    return new Response(
      JSON.stringify({
        error: "some_error",
        error_description: "some description",
        minClientVersion: "0.0.1",
        channels: [],
        messageId: "m_x",
      }),
      { status, headers: { "content-type": "application/json" } }
    );
  }
  return new Response("plain text failure", { status });
}

interface Cmd {
  name: string;
  argv: string[];
  /** Strings that only a successful run prints on stdout. */
  successMarkers: string[];
  expected: Record<number, number>;
  /** logout keeps clearing the local config; every other command must not touch it. */
  configCleared?: boolean;
  /** Statuses whose run is a success by design (logout 404). */
  successStatuses?: number[];
}

const U = ExitCode.UPSTREAM;
const T = ExitCode.TOKEN_EXPIRED;
const N = ExitCode.NOT_FOUND;

const COMMANDS: Cmd[] = [
  {
    name: "tokens revoke",
    argv: ["tokens", "revoke", "tid_a"],
    successMarkers: ["Revoked", "Local config cleared"],
    expected: { 400: U, 401: T, 404: N, 429: U },
  },
  {
    name: "tokens create",
    argv: ["tokens", "create", "--scope", "dovecote:notify"],
    successMarkers: ["token", "tokenId", "some_error"],
    expected: { 400: ExitCode.USAGE, 401: T, 404: U, 429: U },
  },
  {
    name: "channels test",
    argv: ["channels", "test", "ops"],
    successMarkers: ["Probe sent"],
    expected: { 400: U, 401: T, 404: N, 429: U },
  },
  {
    name: "channels list",
    argv: ["channels", "list"],
    successMarkers: ["No channels configured"],
    expected: { 400: U, 401: T, 404: U, 429: U },
  },
  {
    name: "channels list --json",
    argv: ["channels", "list", "--json"],
    successMarkers: ['"channels"'],
    expected: { 400: U, 401: T, 404: U, 429: U },
  },
  {
    name: "tokens list --remote",
    argv: ["tokens", "list", "--remote"],
    successMarkers: ["No tokens."],
    expected: { 400: U, 401: T, 404: U, 429: U },
  },
  {
    name: "notify",
    argv: ["notify", "ops", "--text", "hi"],
    successMarkers: ["Sent:"],
    expected: { 400: U, 401: T, 404: N, 429: U },
  },
  {
    name: "ping (/health)",
    argv: ["ping"],
    successMarkers: ["OK:"],
    expected: { 400: U, 401: U, 404: U, 429: U },
  },
  {
    name: "auth whoami (/health)",
    argv: ["auth", "whoami"],
    // whoami still prints the local identity; only the server-sourced version
    // from the failed /health body must not show up as if it were real.
    successMarkers: ["serverMinClientVersion=0.0.1"],
    expected: { 400: U, 401: U, 404: U, 429: U },
  },
  {
    name: "auth logout",
    argv: ["auth", "logout"],
    successMarkers: ["Logged out."],
    expected: { 400: U, 401: T, 404: ExitCode.OK, 429: U },
    configCleared: true,
    successStatuses: [404],
  },
];

const STATUSES = [400, 401, 404, 429];
const KINDS: BodyKind[] = ["json", "text"];

for (const cmd of COMMANDS) {
  for (const status of STATUSES) {
    for (const kind of KINDS) {
      test(`${cmd.name} on ${status} (${kind} body) → exit ${cmd.expected[status]}`, async () => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runMain({
          argv: cmd.argv,
          env: { HOME: "/no" },
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
          configPath: cfgPath,
          fetchImpl: (async () => respond(status, kind)) as unknown as typeof fetch,
        });

        const succeeds = cmd.successStatuses?.includes(status) ?? false;
        expect(code).toBe(cmd.expected[status]!);
        if (succeeds) {
          expect(out.join("")).toContain(cmd.successMarkers[0]!);
        } else {
          expect(code).not.toBe(ExitCode.OK);
          for (const marker of cmd.successMarkers) {
            expect(out.join("")).not.toContain(marker);
          }
          // Statuses that fall into the generic bucket name the status on stderr.
          if (cmd.expected[status] === U && !cmd.name.includes("(/health)")) {
            expect(err.join("")).toContain(String(status));
          }
        }

        if (cmd.configCleared) {
          await expect(fs.stat(cfgPath)).rejects.toThrow();
        } else {
          expect(await fs.readFile(cfgPath, "utf-8")).toBe(cfgBefore);
        }
      });
    }
  }
}

test("auth logout on 400/429 explains the server-side token was not revoked", async () => {
  for (const status of [400, 429]) {
    await writeConfig(JSON.parse(cfgBefore), cfgPath);
    const err: string[] = [];
    const code = await runMain({
      argv: ["auth", "logout"],
      env: { HOME: "/no" },
      stdout: () => {},
      stderr: (s) => err.push(s),
      configPath: cfgPath,
      fetchImpl: (async () => respond(status, "json")) as unknown as typeof fetch,
    });
    expect(code).toBe(ExitCode.UPSTREAM);
    expect(err.join("")).toContain("not revoked");
    expect(err.join("")).toContain(String(status));
  }
});

// auth login pastes the token on stdin, so it is driven without runMain.
const LOGIN_EXPECTED: Record<number, number> = {
  400: U,
  401: ExitCode.OAUTH_FAILED,
  404: U,
  429: U,
};
for (const status of STATUSES) {
  for (const kind of KINDS) {
    test(`auth login on ${status} (${kind} body) → exit ${LOGIN_EXPECTED[status]}`, async () => {
      const out: string[] = [];
      let code: number;
      try {
        code = await runAuthLogin(
          {
            argv: [],
            globalFlags: {} as any,
            env: { HOME: "/no" },
            stdout: (s) => out.push(s),
            stderr: () => {},
            configPath: cfgPath,
            fetchImpl: (async () => respond(status, kind)) as unknown as typeof fetch,
          },
          { readStdin: async () => "dvct_pasted\n", isTTY: false }
        );
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
        code = e.code;
      }
      expect(code).toBe(LOGIN_EXPECTED[status]!);
      expect(out.join("")).not.toContain("Logged in.");
      expect(await fs.readFile(cfgPath, "utf-8")).toBe(cfgBefore);
    });
  }
}
