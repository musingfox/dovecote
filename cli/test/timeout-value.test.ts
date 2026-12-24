import { test, expect } from "bun:test";
import { runMain } from "../src/main.ts";
import { ExitCode } from "../src/exit-codes.ts";
import { extractGlobalFlags } from "../src/argv.ts";

/** --timeout must be a whole positive number of ms, at most 2147483647. */

const BAD = ["30s", "abc", "0", "-5", "1.5", "", "2147483648"];

for (const v of BAD) {
  for (const form of ["separate", "equals"] as const) {
    test(`--timeout ${JSON.stringify(v)} (${form}) → exit 2, fetch not called`, async () => {
      let calls = 0;
      const err: string[] = [];
      const argv =
        form === "separate" ? ["ping", "--timeout", v] : ["ping", `--timeout=${v}`];
      const code = await runMain({
        argv,
        env: { HOME: "/no/such" },
        stdout: () => {},
        stderr: (s) => err.push(s),
        fetchImpl: (async () => {
          calls++;
          return new Response("{}");
        }) as unknown as typeof fetch,
      });
      expect(code).toBe(ExitCode.USAGE);
      expect(calls).toBe(0);
      expect(err.join("")).toContain("milliseconds");
    });
  }
}

test("--timeout=30s message gives an example and the upper bound", async () => {
  const err: string[] = [];
  await runMain({
    argv: ["ping", "--timeout=30s"],
    env: { HOME: "/no/such" },
    stdout: () => {},
    stderr: (s) => err.push(s),
  });
  expect(err.join("")).toContain("--timeout 30000");
  expect(err.join("")).toContain("2147483647");
});

test("--timeout accepts 300 and the maximum 2147483647", () => {
  expect(extractGlobalFlags(["--timeout", "300"]).global.timeout).toBe(300);
  expect(extractGlobalFlags(["--timeout=2147483647"]).global.timeout).toBe(2147483647);
});
