/**
 * POST /v1/auth/cloudflare-oidc (Cloudflare Workers oidc_tokens exchange).
 * Signatures are verified by jose for real; only the JWKS fetch is replaced.
 */

import { test, expect, mock, beforeAll, afterEach } from "bun:test";
import { Hono } from "hono";
import * as jose from "jose";
import { createAuthCloudflareOidcApp } from "../../src/auth-cloudflare-oidc.js";
import { bearerMiddleware } from "../../src/auth/bearer.js";
import { checkRateLimit } from "../../src/auth/rate-limit.js";
import type { OidcIssuerConfig } from "../../src/auth/oidc-config.js";
import type { Env } from "../../src/types.js";
import { MockKV } from "../helpers/mock-kv.js";
import { freezeAtMinuteStart, restoreClock } from "../helpers/freeze-minute.js";

afterEach(restoreClock);

const ACCOUNT = "a".repeat(32);
const ISSUER = `https://oidc.cloudflare.com/accounts/${ACCOUNT}`;
const AUD = "https://dovecote.example.com";
const WORKER = "1".repeat(32);
const SECOND_WORKER = "2".repeat(32);
const OTHER_WORKER = "3".repeat(32);

let trusted: jose.GenerateKeyPairResult;
let attacker: jose.GenerateKeyPairResult;
let rsa: jose.GenerateKeyPairResult;

beforeAll(async () => {
  trusted = await jose.generateKeyPair("ES256");
  attacker = await jose.generateKeyPair("ES256");
  rsa = await jose.generateKeyPair("RS256");
});

function sign(
  claims: Record<string, unknown> = {},
  opts: { key?: CryptoKey; alg?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new jose.SignJWT({
    iss: ISSUER,
    aud: AUD,
    sub: `worker:${WORKER}`,
    iat: now,
    nbf: now,
    exp: now + 300,
    execution: "deployed",
    ...claims,
  })
    .setProtectedHeader({ alg: opts.alg ?? "ES256", kid: "k", typ: "JWT" })
    .sign(opts.key ?? trusted.privateKey);
}

function setup(envOverrides: Partial<Env> = {}, publicKey?: CryptoKey) {
  const kv = new MockKV();
  const env = {
    OAUTH_KV: kv as any,
    HMAC_PEPPER: "test-pepper",
    CLOUDFLARE_OIDC_ACCOUNT_ID: ACCOUNT,
    CLOUDFLARE_OIDC_ALLOWED_WORKERS: `${WORKER}, ${SECOND_WORKER}`,
    CLOUDFLARE_OIDC_EXPECTED_AUD: AUD,
    ...envOverrides,
  } as Env;
  const issueToken = mock(async (params: { ttlSeconds?: number }) => ({
    token: "dvct_" + "x".repeat(32),
    tokenId: "tid",
    expiresAt: Date.now() + (params.ttlSeconds ?? 0) * 1000,
  }));
  const resolvedIssuers: OidcIssuerConfig[] = [];
  const app = new Hono<{ Bindings: Env }>();
  app.route(
    "/",
    createAuthCloudflareOidcApp({
      issueToken: issueToken as any,
      checkRateLimit,
      jwksResolver: (cfg) => {
        resolvedIssuers.push(cfg);
        return async () => publicKey ?? trusted.publicKey;
      },
    }),
  );
  app.use("/v1/*", bearerMiddleware);
  const post = async (body: string) => {
    const res = await app.fetch(
      new Request("https://dovecote.example.com/v1/auth/cloudflare-oidc", {
        method: "POST",
        headers: { "CF-Connecting-IP": "2a06:98c0:3600::103" },
        body,
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any,
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const exchange = (idToken: string) => post(JSON.stringify({ id_token: idToken }));
  return { post, exchange, issueToken, resolvedIssuers };
}

test("an allowed Worker gets a 15-minute notify-only token", async () => {
  const { exchange, issueToken, resolvedIssuers } = setup();
  const res = await exchange(await sign());
  expect(res.status).toBe(201);
  expect(res.body.token).toStartWith("dvct_");
  expect(issueToken.mock.calls[0]![0]).toMatchObject({
    userId: `worker-${WORKER}`,
    scopes: ["dovecote:notify"],
    ttlSeconds: 900,
  });
  expect(resolvedIssuers[0]!.jwks_uri).toBe(`${ISSUER}/.well-known/jwks.json`);
});

test("every Worker on the comma-separated list is allowed", async () => {
  const { exchange } = setup();
  expect((await exchange(await sign({ sub: `worker:${SECOND_WORKER}` }))).status).toBe(201);
});

test.each([
  ["another Worker", `worker:${OTHER_WORKER}`],
  ["a Preview of an allowed Worker", `worker:${WORKER}:preview:p1`],
  ["local dev of an allowed Worker", `worker:${WORKER}:dev`],
  ["a bare Worker ID", WORKER],
])("%s is refused with 403", async (_name, sub) => {
  const { exchange, issueToken } = setup();
  const res = await exchange(await sign({ sub }));
  expect(res.status).toBe(403);
  expect(res.body.error).toBe("forbidden");
  expect(issueToken).not.toHaveBeenCalled();
});

test.each([
  ["another account", { iss: `https://oidc.cloudflare.com/accounts/${"b".repeat(32)}` }, "untrusted_issuer"],
  ["the federated_credentials issuer", { iss: `${ISSUER}/federated` }, "untrusted_issuer"],
  ["another audience", { aud: "https://staging.example.com" }, "bad_audience"],
  ["an expired token", { exp: Math.floor(Date.now() / 1000) - 3600 }, "expired_token"],
])("%s is refused with 401", async (_name, claims, reason) => {
  const { exchange, issueToken } = setup();
  const res = await exchange(await sign(claims));
  expect(res.status).toBe(401);
  expect(res.body).toEqual({ error: "unauthorized", error_description: reason });
  expect(issueToken).not.toHaveBeenCalled();
});

test("a token signed by another key is refused", async () => {
  const { exchange, issueToken } = setup();
  const res = await exchange(await sign({}, { key: attacker.privateKey }));
  expect(res.status).toBe(401);
  expect(res.body.error_description).toBe("bad_signature");
  expect(issueToken).not.toHaveBeenCalled();
});

test("only ES256 is accepted", async () => {
  const { exchange } = setup({}, rsa.publicKey);
  const res = await exchange(await sign({}, { key: rsa.privateKey, alg: "RS256" }));
  expect(res.status).toBe(401);
});

test.each([
  ["CLOUDFLARE_OIDC_ACCOUNT_ID"],
  ["CLOUDFLARE_OIDC_ALLOWED_WORKERS"],
  ["CLOUDFLARE_OIDC_EXPECTED_AUD"],
])("503 while %s is unset or blank", async (name) => {
  for (const value of [undefined, "", " "]) {
    const { exchange } = setup({ [name]: value });
    const res = await exchange(await sign());
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("misconfigured");
  }
});

test("a blank allowlist is 503, not an open door", async () => {
  const { exchange } = setup({ CLOUDFLARE_OIDC_ALLOWED_WORKERS: " , " });
  expect((await exchange(await sign())).status).toBe(503);
});

test.each([["{"], ["{}"], [""]])("body %p is 400, not the bearer middleware's 401", async (body) => {
  const { post } = setup();
  const res = await post(body);
  expect(res.status).toBe(400);
  expect(res.body.error).toBe("invalid_request");
});

test("the limit is counted per Worker, so refused callers cannot use it up", async () => {
  freezeAtMinuteStart();
  const { exchange } = setup();
  for (let i = 0; i < 6; i++) await exchange(await sign({ sub: `worker:${OTHER_WORKER}` }));
  for (let i = 0; i < 5; i++) expect((await exchange(await sign())).status).toBe(201);
  const limited = await exchange(await sign());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect((await exchange(await sign({ sub: `worker:${SECOND_WORKER}` }))).status).toBe(201);
});
