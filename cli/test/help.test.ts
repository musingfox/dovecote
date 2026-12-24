import { test, expect } from "bun:test";
import { runMain, HELP_TEXT } from "../src/main.ts";
import { ExitCode } from "../src/exit-codes.ts";

// Mirrors AUTH_LOGIN_HELP in src/commands/auth/login.ts (not exported).
const AUTH_LOGIN_HELP_MARKER = "Usage: dovecote auth login [options]";

const CASES: { argv: string[]; own?: boolean }[] = [
  { argv: ["auth", "login"], own: true },
  { argv: ["auth", "logout"] },
  { argv: ["auth", "whoami"] },
  { argv: ["notify", "alerts"] },
  { argv: ["notify"] },
  { argv: ["ping"] },
  { argv: ["channels", "list"] },
  { argv: ["channels", "test", "alerts"] },
  { argv: ["tokens", "create"] },
  { argv: ["tokens", "list"] },
  { argv: ["tokens", "revoke", "tok_1"] },
];

for (const c of CASES) {
  for (const flag of ["--help", "-h"]) {
    test(`runMain: ${[...c.argv, flag].join(" ")} → help, exit 0, no fetch`, async () => {
      const out: string[] = [];
      const err: string[] = [];
      let fetched = 0;
      const code = await runMain({
        argv: [...c.argv, flag],
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        fetchImpl: (async () => {
          fetched++;
          return new Response("{}");
        }) as unknown as typeof fetch,
        configPath: "/nonexistent/dovecote-config.json",
      });
      expect(code).toBe(ExitCode.OK);
      expect(fetched).toBe(0);
      expect(err.join("")).toBe("");
      if (c.own) expect(out.join("")).toContain(AUTH_LOGIN_HELP_MARKER);
      else expect(out.join("")).toBe(HELP_TEXT);
    });
  }
}

test("runMain: bare 'auth --help' / 'tokens --help' / 'channels --help' print HELP_TEXT", async () => {
  for (const g of ["auth", "tokens", "channels"]) {
    const out: string[] = [];
    const code = await runMain({
      argv: [g, "--help"],
      stdout: (s) => out.push(s),
      stderr: () => {},
    });
    expect(code).toBe(ExitCode.OK);
    expect(out.join("")).toBe(HELP_TEXT);
  }
});

// Flags each command actually parses (see cli/src/commands/**). Keep in sync.
const FLAGS: Record<string, string[]> = {
  "auth login": ["--server-url", "--token"],
  "auth logout": [],
  "auth whoami": ["--json"],
  "notify": ["--text", "--stdin", "--embed-json", "--image", "--attach", "--dry-run", "--retry"],
  "channels list": ["--json"],
  "channels test": [],
  "tokens create": ["--scope", "--expires", "--label", "--user"],
  "tokens list": ["--json", "--remote", "--all", "--user"],
  "tokens revoke": [],
  "ping": ["--server-url"],
};

/** Lines of HELP_TEXT belonging to one command: from its heading to the next. */
function section(cmd: string): string {
  const lines = HELP_TEXT.split("\n");
  const isHeading = (l: string) => /^ {2}\S/.test(l);
  const start = lines.findIndex(
    (l) => isHeading(l) && (l.slice(2) === cmd || l.slice(2).startsWith(cmd + " ")),
  );
  expect(start).toBeGreaterThanOrEqual(0);
  let end = start + 1;
  while (end < lines.length && lines[end] !== "" && !isHeading(lines[end]!)) end++;
  return lines.slice(start, end).join("\n");
}

for (const [cmd, flags] of Object.entries(FLAGS)) {
  test(`HELP_TEXT: section for '${cmd}' lists its flags`, () => {
    const s = section(cmd);
    for (const f of flags) expect(s).toContain(f);
  });
}

test("HELP_TEXT: tokens create marks --scope as required", () => {
  expect(section("tokens create")).toMatch(/--scope[^\n]*required/i);
});

test("HELP_TEXT: global flags remain documented", () => {
  expect(HELP_TEXT).toContain("--quiet, -q         Suppress non-error stderr");
  expect(HELP_TEXT).toContain("--verbose, -v       Verbose stderr");
});
