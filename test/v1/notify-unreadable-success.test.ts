import { test, expect, mock, afterEach } from "bun:test";
import { Hono } from "hono";
import v1App from "../../src/api-v1.js";
import type { Env } from "../../src/types.js";
import type { AuthCtx } from "../../src/auth/ctx.js";
import { MockKV } from "../helpers/mock-kv.js";
import { createMockExecutionCtx } from "../helpers/mock-execution-ctx.js";

// Content a channel cannot send (undecodable attachment, attachment-only to
// Telegram) is the caller's error: 400 invalid_request with no upstream call,
// not a retryable-looking 502. Driven through the default-wired v1App.

// A 2xx whose body cannot be read is still a delivered message: /v1/notify
// answers 200 and the channel is called exactly once (no 502 → CLI retry).

const auth: AuthCtx = {
  userId: "u",
  scopes: ["dovecote:notify"],
  authMethod: "api_token",
  ip: "127.0.0.1",
  tokenId: "t",
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function makeEnv(): Promise<Env> {
  const kv = new MockKV();
  await kv.put(
    "channel:discord-main",
    JSON.stringify({ service: "discord", id: "main", webhookUrl: "https://discord.com/api/webhooks/123/abc" })
  );
  await kv.put(
    "channel:telegram-ops",
    JSON.stringify({ service: "telegram", id: "ops", botToken: "123:ABC", chatId: "chat1" })
  );
  return { OAUTH_KV: kv as any, HMAC_PEPPER: "test-pepper-32-characters-long" } as Env;
}

async function notify(channel: string, content: unknown): Promise<Response> {
  const app = new Hono<{ Bindings: Env; Variables: { auth: AuthCtx } }>();
  app.use("*", async (c, next) => {
    c.set("auth", auth);
    await next();
  });
  app.route("/v1", v1App);
  return app.fetch(
    new Request("http://localhost/v1/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel, content }),
    }),
    await makeEnv(),
    createMockExecutionCtx(null) as any
  );
}

test("discord 200 non-JSON body via /v1/notify → 200, fetch called once", async () => {
  const fetchMock = mock(() => Promise.resolve(new Response("<html>ok</html>", { status: 200 })));
  globalThis.fetch = fetchMock as any;
  const res = await notify("discord-main", { text: "hi" });
  expect(res.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("discord 204 via /v1/notify → 200, fetch called once", async () => {
  const fetchMock = mock(() => Promise.resolve(new Response(null, { status: 204 })));
  globalThis.fetch = fetchMock as any;
  const res = await notify("discord-main", { text: "hi" });
  expect(res.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("telegram 200 non-JSON body via /v1/notify → 200, fetch called once", async () => {
  const fetchMock = mock(() => Promise.resolve(new Response("<html>ok</html>", { status: 200 })));
  globalThis.fetch = fetchMock as any;
  const res = await notify("telegram-ops", { text: "hi" });
  expect(res.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
