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

test("discord attachment with invalid base64 → 400 invalid_request, fetch never called", async () => {
  const fetchMock = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
  globalThis.fetch = fetchMock as any;

  const res = await notify("discord-main", {
    text: "hi",
    attachment: { filename: "a.png", data: "!!!not base64!!!" },
  });

  expect(res.status).toBe(400);
  const body = (await res.json()) as any;
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("attachment.data is not valid base64");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("telegram attachment-only → 400 invalid_request, fetch never called", async () => {
  const fetchMock = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
  globalThis.fetch = fetchMock as any;

  const res = await notify("telegram-ops", {
    attachment: { filename: "a.png", data: "aGVsbG8=" },
  });

  expect(res.status).toBe(400);
  const body = (await res.json()) as any;
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("Telegram requires text or embed content");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("discord real network error still → 502 upstream_error", async () => {
  globalThis.fetch = mock(() => Promise.reject(new TypeError("fetch failed"))) as any;

  const res = await notify("discord-main", { text: "hi" });

  expect(res.status).toBe(502);
  const body = (await res.json()) as any;
  expect(body.error).toBe("upstream_error");
  expect(body.error_description).toBe("Network error reaching Discord");
});

test("discord valid base64 containing newlines still sends → 200", async () => {
  const fetchMock = mock(() =>
    Promise.resolve(new Response(JSON.stringify({ id: "m1", channel_id: "c1" }), { status: 200 }))
  );
  globalThis.fetch = fetchMock as any;

  const res = await notify("discord-main", {
    text: "hi",
    attachment: { filename: "a.txt", data: "aGVs\nbG8=\n" },
  });

  expect(res.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

const emptyTextInputs: Array<[string, unknown]> = [
  ["image-only embed", { embed: { image: { url: "https://example.com/a.png" } } }],
  ["footer-only embed", { embed: { footer: { text: "foot" } } }],
  ["empty embed object", { embed: {} }],
  ["empty string text", { text: "" }],
];

for (const [name, content] of emptyTextInputs) {
  test(`telegram ${name} → 400 invalid_request, fetch never called`, async () => {
    const fetchMock = mock(() => Promise.resolve(new Response("{}", { status: 200 })));
    globalThis.fetch = fetchMock as any;

    const res = await notify("telegram-ops", content);

    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toBe("Telegram requires text or embed content");
    expect(fetchMock).not.toHaveBeenCalled();
  });
}

test("telegram embed with only a title still sends → 200", async () => {
  const fetchMock = mock(() =>
    Promise.resolve(
      new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 1 } } }), { status: 200 })
    )
  );
  globalThis.fetch = fetchMock as any;

  const res = await notify("telegram-ops", { embed: { title: "Hello" } });

  expect(res.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
