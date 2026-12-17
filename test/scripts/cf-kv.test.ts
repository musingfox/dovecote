/**
 * WizardLocalTokenMint contract tests — makeCfKv adapter + issueToken driven
 * through it (the wizard's local-mint path, no server endpoint).
 */
import { test, expect } from "bun:test";
import {
  makeCfKv,
  resolveWorkerTarget,
  type CfRunResult,
  type CfRunner,
} from "../../scripts/lib/cf-kv.js";
import { issueToken, KVWriteError } from "../../src/auth/api-token.js";
import type { Env } from "../../src/types.js";

const STAGING_NAMESPACE_ID = "869f4dd5df204c97842095366bf169e1";
const PRODUCTION_NAMESPACE_ID = "371678f8ea88456eb1bf37b13fe265a7";

function makeRunnerStub(failOnCall?: number): {
  runner: CfRunner;
  calls: string[][];
  inputs: (string | undefined)[];
} {
  const calls: string[][] = [];
  const inputs: (string | undefined)[] = [];
  const runner: CfRunner = (args, input) => {
    calls.push(args);
    inputs.push(input);
    if (failOnCall !== undefined && calls.length === failOnCall) {
      return { code: 1, stderr: "simulated cf failure" };
    }
    return { code: 0 };
  };
  return { runner, calls, inputs };
}

test("resolveWorkerTarget: each mode resolves its Worker name and OAUTH_KV namespace id from cloudflare.config.ts", async () => {
  expect(await resolveWorkerTarget("staging")).toEqual({
    name: "dovecote-staging",
    kvNamespaceId: STAGING_NAMESPACE_ID,
  });
  expect(await resolveWorkerTarget("production")).toEqual({
    name: "dovecote",
    kvNamespaceId: PRODUCTION_NAMESPACE_ID,
  });
});

test("WizardLocalTokenMint T1: put() translates to the exact cf argv, with the value on stdin and not in argv", async () => {
  const { runner, calls, inputs } = makeRunnerStub();
  const kv = makeCfKv("staging", runner);
  await kv.put("apitoken:abc", '{"x":1}', { expirationTtl: 7776000 });
  expect(calls).toEqual([
    [
      "kv",
      "keys",
      "put",
      "apitoken:abc",
      "--namespace-id",
      STAGING_NAMESPACE_ID,
      "--file",
      "/dev/stdin",
      "--expiration-ttl",
      "7776000",
    ],
  ]);
  expect(inputs).toEqual(['{"x":1}']);
  expect(calls[0]).not.toContain('{"x":1}');
});

test("WizardLocalTokenMint T2: issueToken over the adapter mints dvct_* via exactly 3 cf puts (apitoken:/apitoken_hash:/apitoken_user:u1:)", async () => {
  const { runner, calls, inputs } = makeRunnerStub();
  const adapter = makeCfKv("staging", runner);
  const env = { OAUTH_KV: adapter, HMAC_PEPPER: "p" } as unknown as Env;

  const result = await issueToken(
    { userId: "u1", scopes: ["dovecote:notify"], ttlSeconds: 7776000 },
    env,
  );

  expect(result.token.startsWith("dvct_")).toBe(true);
  expect(calls).toHaveLength(3);
  // key sits at argv[3] (after kv keys put)
  const keys = calls.map((argv) => argv[3]!);
  expect(keys[0]!.startsWith("apitoken:")).toBe(true);
  expect(keys[1]!.startsWith("apitoken_hash:")).toBe(true);
  expect(keys[2]!.startsWith("apitoken_user:u1:")).toBe(true);
  // the user-index value is "" and still travels on stdin
  expect(inputs[2]).toBe("");
  expect(inputs[0]).not.toBe("");
  // every write carries the TTL and targets the staging namespace
  for (const argv of calls) {
    expect(argv.slice(4)).toEqual([
      "--namespace-id",
      STAGING_NAMESPACE_ID,
      "--file",
      "/dev/stdin",
      "--expiration-ttl",
      "7776000",
    ]);
    expect(argv).not.toContain(result.token);
  }
});

test("WizardLocalTokenMint T3: runner non-zero exit on the second key throws KVWriteError", async () => {
  const { runner, calls } = makeRunnerStub(2);
  const adapter = makeCfKv("staging", runner);
  const env = { OAUTH_KV: adapter, HMAC_PEPPER: "p" } as unknown as Env;

  await expect(
    issueToken({ userId: "u1", scopes: ["dovecote:notify"], ttlSeconds: 7776000 }, env),
  ).rejects.toBeInstanceOf(KVWriteError);
  expect(calls).toHaveLength(2);
});

test("makeCfKv: onWrite progress hook fires per key", async () => {
  const { runner } = makeRunnerStub();
  const seen: string[] = [];
  const kv = makeCfKv("production", runner, (key) => seen.push(key));
  await kv.put("apitoken:z", "{}", { expirationTtl: 60 });
  expect(seen).toEqual(["apitoken:z"]);
});

test("WizardLocalTokenMint: put() without a TTL omits --expiration-ttl and targets the production namespace", async () => {
  const { runner, calls } = makeRunnerStub();
  await makeCfKv("production", runner).put("k", "v");
  expect(calls[0]).toEqual([
    "kv",
    "keys",
    "put",
    "k",
    "--namespace-id",
    PRODUCTION_NAMESPACE_ID,
    "--file",
    "/dev/stdin",
  ]);
});

test("WizardLocalTokenMint: a failing put throws naming the key, the exit code and stderr", async () => {
  const runner: CfRunner = () => ({ code: 1, stderr: "boom" });
  const kv = makeCfKv("staging", runner);
  await expect(kv.put("k", "")).rejects.toThrow(/cf kv keys put failed for k \(exit 1\): boom/);
});

// ---------- CfKvGetRecord ----------

/** The output `cf kv keys get` produces when the key does not exist. */
function notFoundStderr(): string {
  return "Cloudflare API error [10009]: key not found (404 Not Found)";
}

function makeGetRunner(result: CfRunResult): {
  runner: CfRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: CfRunner = (args) => {
    calls.push(args);
    return result;
  };
  return { runner, calls };
}

test("CfKvGetRecord T1: a present key resolves to its stored value verbatim", async () => {
  const { runner } = makeGetRunner({ code: 0, stdout: '{"service":"telegram"}\n' });
  const kv = makeCfKv("staging", runner);
  await expect(kv.get("channel:telegram-ops")).resolves.toBe('{"service":"telegram"}\n');
});

test("CfKvGetRecord T2: get() targets the deployed namespace by id and reads the value as text", async () => {
  const { runner, calls } = makeGetRunner({ code: 0, stdout: "{}" });
  const kv = makeCfKv("production", runner);
  await kv.get("channel:telegram-ops");
  expect(calls).toEqual([
    [
      "kv",
      "keys",
      "get",
      "channel:telegram-ops",
      "--namespace-id",
      PRODUCTION_NAMESPACE_ID,
      "--text",
    ],
  ]);
});

test("CfKvGetRecord T3: a missing key ([10009] / 404 Not Found) resolves to null, not an error", async () => {
  const { runner } = makeGetRunner({ code: 1, stderr: notFoundStderr() });
  const kv = makeCfKv("staging", runner);
  await expect(kv.get("channel:telegram-nope")).resolves.toBeNull();
});

test("CfKvGetRecord T3b: the not-found markers are also read from stdout", async () => {
  const { runner } = makeGetRunner({ code: 1, stdout: notFoundStderr() });
  const kv = makeCfKv("staging", runner);
  await expect(kv.get("channel:telegram-nope")).resolves.toBeNull();
});

test("CfKvGetRecord T4: a non-404 cf failure throws, naming the key and the exit code", async () => {
  const { runner } = makeGetRunner({ code: 1, stderr: "Authentication error" });
  const kv = makeCfKv("staging", runner);
  await expect(kv.get("channel:x")).rejects.toThrow(/channel:x/);
  await expect(kv.get("channel:x")).rejects.toThrow(/1/);
});

test("CfKvGetRecord T5: a 404 without the [10009] code is a real failure, not a missing key", async () => {
  const { runner } = makeGetRunner({ code: 1, stderr: "404 Not Found: no such namespace" });
  const kv = makeCfKv("staging", runner);
  await expect(kv.get("channel:x")).rejects.toThrow(/channel:x/);
});
