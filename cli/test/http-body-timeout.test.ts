import { test, expect, beforeEach, afterEach } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpClient, ResponseBodyError } from "../src/http.ts";
import { writeConfig, readConfig } from "../src/config.ts";
import { CliError, ExitCode } from "../src/exit-codes.ts";

/**
 * The timeout covers reading the body, not just the headers. The fake
 * response has its headers already but a body stream that only ends (with an
 * AbortError, as a real fetch body does) when the request's signal aborts.
 */

let tmpDir: string;
let cfgPath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(join(tmpdir(), "dovecote-body-timeout-"));
  cfgPath = join(tmpDir, "config.json");
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function stuckBodyResponse(status: number, signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        controller.error(e);
      });
    },
  });
  return new Response(body, { status });
}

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

test("request: headers arrived but body stuck → times out (2xx → ResponseBodyError carrying the status)", async () => {
  const client = createHttpClient({
    serverUrl: "https://srv",
    config: null,
    fetchImpl: (async (_u: any, init?: RequestInit) =>
      stuckBodyResponse(200, init?.signal)) as typeof fetch,
  });
  const result = await withCap(
    client.request({ path: "/v1/channels", noAuth: true, timeoutMs: 50 }).then(
      () => "resolved" as const,
      (e) => e
    )
  );
  expect(result).toBeInstanceOf(CliError);
  const err = result as CliError;
  expect(err.code).toBe(ExitCode.UPSTREAM);
  expect(err).toBeInstanceOf(ResponseBodyError);
  expect((err as ResponseBodyError).status).toBe(200);
  expect(err.message).toContain("not fully read within 50ms");
});

test("renew: headers arrived but body stuck → swallowed, original request still fires", async () => {
  const NOW = 1_700_000_000_000;
  await writeConfig(
    {
      serverUrl: "https://srv",
      tokens: [
        {
          tokenId: "tid_old",
          token: "dvct_old",
          userId: "operator",
          scopes: ["dovecote:notify"],
          expiresAt: NOW + 7 * 86400 * 1000,
        },
      ],
    },
    cfgPath
  );
  const calls: string[] = [];
  const client = createHttpClient({
    serverUrl: "https://srv",
    config: await readConfig(cfgPath),
    configPath: cfgPath,
    now: () => NOW,
    fetchImpl: (async (url: any, init?: RequestInit) => {
      calls.push(String(url));
      if (String(url).endsWith("/renew")) return stuckBodyResponse(201, init?.signal);
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });

  // The renew timer is a fixed 30_000ms; shorten only that one.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) =>
    realSetTimeout(fn, ms === 30_000 ? 20 : ms, ...rest)) as typeof setTimeout;
  try {
    const res = await withCap(client.request({ path: "/v1/channels" }));
    expect(res).not.toBe("capped");
    expect((res as { status: number }).status).toBe(200);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  expect(calls).toEqual(["https://srv/v1/tokens/tid_old/renew", "https://srv/v1/channels"]);
});
