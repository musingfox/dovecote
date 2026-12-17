/**
 * POST /v1/auth/cloudflare-oidc — trades the JWT a Cloudflare Worker gets from
 * its `oidc_tokens` binding for a short-lived `dvct_*` token.
 *
 * Mounted before the /v1/* bearer middleware, like auth-github-oidc.ts.
 */

import { Hono } from "hono";
import type { ExecutionContext } from "@cloudflare/workers-types";
import type { Env } from "./types.js";
import { tokenExchangeCloudflareOidcRequestSchema } from "./contracts/tokens.js";
import { OIDC_TOKEN_TTL_SECONDS } from "./auth/api-token.js";
import { writeAudit } from "./auth/audit.js";
import { issueTokenFlow } from "./auth/issue-token-flow.js";
import { getOidcClockToleranceSec } from "./auth/oidc-config.js";
import { verifyOidcIdToken } from "./auth/oidc-verify.js";
import { defaultJwksResolver, type GithubOidcServices } from "./auth-github-oidc.js";

const SCOPES = ["dovecote:notify"];

export type CloudflareOidcServices = Pick<
  GithubOidcServices,
  "issueToken" | "checkRateLimit" | "jwksResolver"
>;

export function createAuthCloudflareOidcApp(services: CloudflareOidcServices) {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/v1/auth/cloudflare-oidc", async (c) => {
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
    const auditFailure = (reason: string, extras: { issuer?: string; userId?: string } = {}) =>
      writeAudit(env, ctx, {
        event: "auth.exchange.oidc",
        ok: false,
        reason,
        authMethod: "oidc",
        ip,
        scope: "",
        ...extras,
      });

    const accountId = env.CLOUDFLARE_OIDC_ACCOUNT_ID?.trim();
    const audience = env.CLOUDFLARE_OIDC_EXPECTED_AUD?.trim();
    const allowedWorkers = (env.CLOUDFLARE_OIDC_ALLOWED_WORKERS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (!accountId || !audience || allowedWorkers.length === 0) {
      auditFailure("misconfigured");
      return c.json({ error: "misconfigured" }, 503);
    }

    const parsed = tokenExchangeCloudflareOidcRequestSchema.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!parsed.success) {
      auditFailure("invalid_request");
      return c.json(
        { error: "invalid_request", error_description: "Body must be JSON with an id_token" },
        400,
      );
    }

    const issuer = `https://oidc.cloudflare.com/accounts/${accountId}`;
    const outcome = await verifyOidcIdToken({
      idToken: parsed.data.id_token,
      allowList: [
        { issuer, jwks_uri: `${issuer}/.well-known/jwks.json`, audience, alg: "ES256" },
      ],
      clockToleranceSec: getOidcClockToleranceSec(env),
      jwksResolver: services.jwksResolver ?? defaultJwksResolver,
    });
    if (outcome.kind !== "ok") {
      auditFailure(outcome.kind);
      return c.json({ error: "unauthorized", error_description: outcome.kind }, 401);
    }

    // Whole-string match: a prefix match would also admit the Worker's
    // Previews, whose sub is `worker:<id>:preview:<preview id>`.
    const workerId = allowedWorkers.find((id) => outcome.subClaim === `worker:${id}`);
    if (!workerId) {
      auditFailure("forbidden", { issuer });
      return c.json({ error: "forbidden" }, 403);
    }
    const userId = `worker-${workerId}`;

    // Counted per Worker and after verification, because Cloudflare gives every
    // cross-zone Worker subrequest the same CF-Connecting-IP: a per-IP limit
    // would let anyone's Worker use up the quota.
    const rl = await services.checkRateLimit(env.OAUTH_KV, workerId, "cloudflare-oidc");
    if (!rl.allowed) {
      auditFailure("rate_limited", { issuer, userId });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" },
      );
    }

    return issueTokenFlow(c, {
      env,
      ctx,
      ip,
      userId,
      scopes: SCOPES,
      ttlSeconds: OIDC_TOKEN_TTL_SECONDS,
      authMethod: "oidc",
      auditEvent: "auth.exchange.oidc",
      auditExtras: { issuer },
      auditScope: SCOPES.join(" "),
      successStatus: 201,
      missingPepperOpts: { auditReason: "misconfigured" },
      services: { issueToken: services.issueToken },
    });
  });

  return app;
}
