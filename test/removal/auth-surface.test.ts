import { test, expect } from "bun:test";
import app from "../../src/index.js";
import type { Env } from "../../src/types.js";
import { MockKV } from "../helpers/mock-kv.js";
import { issueToken } from "../../src/auth/api-token.js";
import { createMockExecutionCtx } from "../helpers/mock-execution-ctx.js";

function makeEnv(overrides: Partial<Env> = {}): Env {
  const kv = new MockKV();
  return {
    OAUTH_KV: kv as any,
    HMAC_PEPPER: "test-pepper",
    ADMIN_REVOKE_TOKEN: "admin-tok",
    ...overrides,
  } as Env;
}

test("removal: POST /admin/issue-token with Bearer ADMIN_REVOKE_TOKEN returns 404 (AdminIssueTokenRemoved T1)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/admin/issue-token", {
    method: "POST",
    headers: {
      Authorization: "Bearer admin-tok",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      userId: "alice",
      scopes: ["dovecote:notify"],
    }),
  });
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(404);
});

// CfAccessOidcRemoved T1-T3 (surface through main app)
test("removal: POST /v1/auth/exchange-oidc without auth -> 401 (CfAccessOidcRemoved T1)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/v1/auth/exchange-oidc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id_token: "x" }),
  });
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(401);
});

test("removal: GET /oidc/callback -> 404 (T2)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/oidc/callback?code=x&state=y");
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(404);
});

test("removal: GET /oidc/redirect -> 404 (T3)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/oidc/redirect?response_type=code&client_id=c");
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(404);
});

// CliBrowserLoginRemoved: the CLI signs in with a pasted dvct token, so the
// OAuth-for-dvct exchange is gone. A live admin dvct token now clears the
// /v1/* bearer wall and finds no route; the exchange answered it with 401.
test("removal: POST /v1/auth/exchange with a live dvct bearer -> 404 (CliBrowserLoginRemoved)", async () => {
  const env = makeEnv();
  const { token } = await issueToken({ userId: "alice", scopes: ["dovecote:admin", "dovecote:notify"] }, env);
  const req = new Request("https://example.com/v1/auth/exchange", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(404);
});

// DeviceFlowRemoved T1-T3
test("removal: POST /v1/auth/device-authorize without auth -> 401 no device_code (T1)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/v1/auth/device-authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: "x" }),
  });
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(401);
  const b = await res.text();
  expect(b).not.toContain("device_code");
});

test("removal: GET /device -> 404 (T2)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/device");
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(404);
});

test("removal: POST /v1/auth/exchange-device -> 401 (T3)", async () => {
  const env = makeEnv();
  const req = new Request("https://example.com/v1/auth/exchange-device", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "d" }),
  });
  const res = await app.fetch(req, env, createMockExecutionCtx());
  expect(res.status).toBe(401);
});
