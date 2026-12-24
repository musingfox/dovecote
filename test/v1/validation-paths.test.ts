import { test, expect, mock, beforeEach } from "bun:test";
import { Hono } from "hono";
import { createV1App } from "../../src/api-v1.js";
import type { Env } from "../../src/types.js";
import type { AuthCtx } from "../../src/auth/ctx.js";
import { MockKV } from "../helpers/mock-kv.js";

function makeServices() {
  return {
    sendNotification: mock(async () => ({ success: true })),
    listChannels: mock(async () => [] as any[]),
    issueToken: mock(async () => ({ token: "dvct_x", tokenId: "tid", expiresAt: 1 })),
    revokeToken: mock(async () => ({ revoked: true })),
    checkRateLimit: mock(async () => ({ allowed: true, current: 1 })),
  };
}

function buildApp(auth: AuthCtx) {
  const v1 = createV1App(makeServices() as any);
  const app = new Hono<{ Bindings: Env; Variables: { auth: AuthCtx } }>();
  app.use("/v1/*", async (c, next) => {
    c.set("auth", auth);
    await next();
  });
  app.route("/v1", v1);
  return app;
}

const env = (): Env => ({ OAUTH_KV: new MockKV() as any, HMAC_PEPPER: "test-pepper" });
const execCtx = () => ({
  props: null,
  waitUntil: (_p: Promise<any>) => {},
  passThroughOnException: () => {},
});

const AUTH: AuthCtx = {
  userId: "admin-1",
  scopes: ["dovecote:admin", "dovecote:notify"],
  authMethod: "api_token",
  ip: "1.2.3.4",
  tokenId: "tid_admin",
};

async function post(path: string, payload: unknown) {
  const req = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const res = await buildApp(AUTH).fetch(req, env(), execCtx());
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(() => mock.restore());

test("notify: missing content names the content path", async () => {
  const { status, body } = await post("/v1/notify", { channel: "telegram" });
  expect(status).toBe(400);
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("content: Required");
});

test("notify: embed field missing value names the full path", async () => {
  const { status, body } = await post("/v1/notify", {
    channel: "telegram",
    content: { embed: { fields: [{ name: "n" }] } },
  });
  expect(status).toBe(400);
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("content.embed.fields.0.value: Required");
});

test("notify: attachment missing data names the full path", async () => {
  const { status, body } = await post("/v1/notify", {
    channel: "telegram",
    content: { attachment: { filename: "a.txt" } },
  });
  expect(status).toBe(400);
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("content.attachment.data: Required");
});

test("tokens: empty body reports the first missing field", async () => {
  const { status, body } = await post("/v1/tokens", {});
  expect(status).toBe(400);
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toBe("userId: Required");
});

test("renew: invalid expiresIn names its path", async () => {
  const { status, body } = await post("/v1/tokens/tid_admin/renew", { expiresIn: 5 });
  expect(status).toBe(400);
  expect(body.error).toBe("invalid_request");
  expect(body.error_description).toStartWith("expiresIn: ");
});
