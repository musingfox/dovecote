import { Hono } from "hono";
import type { Env } from "./types.js";
import type { AuthCtx } from "./auth/ctx.js";
import type { ExecutionContext, KVNamespace } from "@cloudflare/workers-types";
import type { MessageContent } from "./channels/types.js";
import {
  sendNotification as _sendNotification,
  recordNotifySend,
  classifySendFailure,
} from "./services/notifications.js";
import { listChannels as _listChannels } from "./services/channels.js";
import { ScopeError, NotFoundError, UpstreamError } from "./services/errors.js";
import { describeFirstIssue } from "./contracts/validation.js";
import { messageContentSchema } from "./contracts/notifications.js";
import {
  tokenIssueRequestSchema,
  tokenRenewRequestSchema,
  expiresInToSeconds,
} from "./contracts/tokens.js";
import {
  issueToken as _issueToken,
  revokeToken as _revokeToken,
  getTokenMetadataByTokenId as _getTokenMetadataByTokenId,
  deleteTokenEntries as _deleteTokenEntries,
  listUserTokens as _listUserTokens,
  listAllTokens as _listAllTokens,
  OIDC_TOKEN_TTL_SECONDS,
  type IssueResult,
  type RevokeResult,
  type TokenMetadata as ApiTokenMetadata,
  type TokenListResult,
} from "./auth/api-token.js";
import { checkRateLimit as _checkRateLimit, type RateLimitResult } from "./auth/rate-limit.js";
import { writeAudit } from "./auth/audit.js";
import { issueTokenFlow } from "./auth/issue-token-flow.js";
import type { SendResult, ChannelConfig } from "./types.js";

type V1Vars = { Bindings: Env; Variables: { auth: AuthCtx } };

export type V1Services = {
  sendNotification: (
    env: Env,
    auth: AuthCtx,
    ctx: ExecutionContext,
    args: { channel: string; content: MessageContent }
  ) => Promise<SendResult>;
  listChannels: (env: Env, auth: AuthCtx) => Promise<ChannelConfig[]>;
  issueToken: (
    params: { userId: string; scopes: string[]; label?: string; ttlSeconds?: number },
    env: Env
  ) => Promise<IssueResult>;
  revokeToken: (
    params: { tokenId: string; env: Env },
    env: Env
  ) => Promise<RevokeResult>;
  checkRateLimit: (
    kv: KVNamespace,
    ip: string,
    namespace: string,
    limit?: number
  ) => Promise<RateLimitResult>;
  getTokenMetadataByTokenId?: (
    tokenId: string,
    env: Env
  ) => Promise<ApiTokenMetadata | null>;
  deleteTokenEntries?: (
    meta: ApiTokenMetadata,
    env: Env
  ) => Promise<void>;
  // Optional list helpers; default-wired below. Surfaced as service slots so
  // tests can inject stubs without populating MockKV with thousands of keys.
  listUserTokens?: (userId: string, env: Env) => Promise<TokenListResult>;
  listAllTokens?: (env: Env) => Promise<TokenListResult>;
};

// Error mapping helper
function parseNotifyLimit(value?: string): number {
  if (value === undefined) return 60;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 60;
}

function mapError(c: any, err: unknown): Response {
  if (err instanceof ScopeError) {
    return c.json({ error: "forbidden", error_description: err.message }, 403);
  }
  if (err instanceof NotFoundError) {
    return c.json({ error: "not_found", error_description: err.message }, 404);
  }
  if (err instanceof UpstreamError) {
    return c.json({ error: "upstream_error", error_description: err.message }, 502);
  }
  return c.json({ error: "internal_error", error_description: "internal error" }, 500);
}

/**
 * Build the /v1 router with injected service implementations.
 * Production code uses createV1App() (default-wired). Tests pass mocks.
 */
export function createV1App(services: V1Services) {
  const v1 = new Hono<V1Vars>();

  // POST /v1/notify
  v1.post("/notify", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = auth.ip;

    const rl = await services.checkRateLimit(
      env.OAUTH_KV,
      ip,
      "notify",
      parseNotifyLimit(env.NOTIFY_RATE_LIMIT_PER_MINUTE)
    );
    if (!rl.allowed) {
      recordNotifySend(env, ctx, auth, { ok: false, reason: "rate_limited" });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" }
      );
    }

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      recordNotifySend(env, ctx, auth, { ok: false, reason: "invalid_json" });
      return c.json({ error: "invalid_request", error_description: "Invalid JSON" }, 400);
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      recordNotifySend(env, ctx, auth, { ok: false, reason: "invalid_request" });
      return c.json(
        { error: "invalid_request", error_description: "Body must be a JSON object" },
        400
      );
    }

    const channel = typeof body.channel === "string" ? body.channel : undefined;
    const result = messageContentSchema.safeParse(body.content);
    if (!result.success) {
      recordNotifySend(env, ctx, auth, { ok: false, reason: "invalid_request", channel });
      const errorMessage = describeFirstIssue(result.error, ["content"]);
      return c.json(
        { error: "invalid_request", error_description: errorMessage },
        400
      );
    }

    if (channel === undefined) {
      recordNotifySend(env, ctx, auth, { ok: false, reason: "invalid_request" });
      return c.json(
        { error: "invalid_request", error_description: "channel must be a string" },
        400
      );
    }

    try {
      const sendResult: SendResult = await services.sendNotification(env, auth, ctx!, {
        channel,
        content: body.content,
      });

      if (!sendResult.success) {
        const failure = classifySendFailure(sendResult);
        if (failure === "invalid_request") {
          return c.json(
            {
              error: "invalid_request",
              error_description: sendResult.error || "Channel rejected the content",
            },
            400
          );
        }
        if (failure === "upstream_error") {
          return c.json(
            {
              error: "upstream_error",
              error_description: sendResult.error || "Channel provider failed",
            },
            502
          );
        }
        return c.json(
          { error: "not_found", error_description: sendResult.error || "Unknown channel" },
          404
        );
      }

      return c.json(sendResult);
    } catch (err) {
      return mapError(c, err);
    }
  });

  // GET /v1/channels
  v1.get("/channels", async (c) => {
    const auth = c.get("auth");
    const env = c.env;

    try {
      // Gate the scope here, ahead of the service call: the listing is now a KV
      // read, and an unauthorised caller must not reach it at all.
      if (!auth.scopes.includes("dovecote:notify")) {
        throw new ScopeError("dovecote:notify");
      }
      const channels = await services.listChannels(env, auth);
      return c.json({ channels });
    } catch (err) {
      return mapError(c, err);
    }
  });

  // GET /v1/auth/whoami — dvct bearer introspects its own metadata (WhoamiEndpoint contract)
  v1.get("/auth/whoami", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const getMeta = services.getTokenMetadataByTokenId ?? _getTokenMetadataByTokenId;
    if (!auth.tokenId) {
      return c.json({ error: "invalid_token", error_description: "tokenId missing from auth" }, 401);
    }
    const meta = await getMeta(auth.tokenId, env);
    if (!meta) {
      // Bearer verified but canonical apitoken:<tokenId> record is gone —
      // a server-side index inconsistency, not a rejected token (contract:
      // 500 internal_error, distinguishable from 401 invalid_token).
      return c.json({ error: "internal_error" }, 500);
    }
    return c.json({
      userId: auth.userId,
      tokenId: auth.tokenId,
      scopes: auth.scopes,
      expiresAt: meta.expiresAt,
    });
  });

  // GET /v1/tokens — self-list + admin-list (Phase 4.3 / C-Endpoint-ListSelf+ListAdmin)
  v1.get("/tokens", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = auth.ip;
    const scopeStr = auth.scopes.join(" ");

    const userIdFilter = c.req.query("userId");
    const isAdmin = auth.scopes.includes("dovecote:admin");

    // Non-admin: refuse to list another user's tokens (loud 403, not silent ignore)
    if (userIdFilter && !isAdmin && userIdFilter !== auth.userId) {
      writeAudit(env, ctx, {
        event: "token.list",
        ok: false,
        reason: "forbidden",
        userIdFilter,
        authMethod: auth.authMethod,
        ip,
        scope: scopeStr,
      });
      return c.json(
        {
          error: "forbidden",
          error_description:
            "Cannot list tokens of another user without dovecote:admin",
        },
        403
      );
    }

    // Rate limit (shared "tokens" namespace with issue/revoke/renew).
    const rl = await services.checkRateLimit(env.OAUTH_KV, ip, "tokens");
    if (!rl.allowed) {
      writeAudit(env, ctx, {
        event: "token.list",
        ok: false,
        reason: "rate_limited",
        ...(userIdFilter ? { userIdFilter } : {}),
        authMethod: auth.authMethod,
        ip,
        scope: scopeStr,
      });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" }
      );
    }

    try {
      const listUserFn = services.listUserTokens ?? _listUserTokens;
      const listAllFn = services.listAllTokens ?? _listAllTokens;
      let result: TokenListResult;
      if (userIdFilter) {
        result = await listUserFn(userIdFilter, env);
      } else if (isAdmin) {
        result = await listAllFn(env);
      } else {
        result = await listUserFn(auth.userId, env);
      }

      writeAudit(env, ctx, {
        event: "token.list",
        ok: true,
        count: result.tokens.length,
        truncated: result.truncated,
        ...(userIdFilter ? { userIdFilter } : {}),
        authMethod: auth.authMethod,
        ip,
        scope: scopeStr,
      });

      return c.json(
        { tokens: result.tokens, truncated: result.truncated },
        200
      );
    } catch (_err) {
      writeAudit(env, ctx, {
        event: "token.list",
        ok: false,
        reason: "internal_error",
        ...(userIdFilter ? { userIdFilter } : {}),
        authMethod: auth.authMethod,
        ip,
        scope: scopeStr,
      });
      return c.json(
        { error: "internal_error", error_description: "internal error" },
        500
      );
    }
  });

  // POST /v1/tokens — admin-gated token issuance (C2.5.a)
  v1.post("/tokens", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = auth.ip;
    const scope = auth.scopes.join(" ");

    // Admin gate
    if (!auth.scopes.includes("dovecote:admin")) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "forbidden",
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "forbidden", error_description: "Missing scope: dovecote:admin" },
        403
      );
    }

    // Rate limit (namespace "tokens")
    const rl = await services.checkRateLimit(env.OAUTH_KV, ip, "tokens");
    if (!rl.allowed) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "rate_limited",
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" }
      );
    }

    // Parse and validate body
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "invalid_json",
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "invalid_request", error_description: "Invalid JSON body" },
        400
      );
    }
    const parsed = tokenIssueRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "invalid_request",
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      const msg = describeFirstIssue(parsed.error);
      return c.json({ error: "invalid_request", error_description: msg }, 400);
    }
    const body = parsed.data;

    const ttlSeconds = body.expiresIn ? expiresInToSeconds(body.expiresIn) : undefined;
    return issueTokenFlow(c, {
      env,
      ctx,
      ip,
      userId: body.userId,
      scopes: body.scopes,
      label: body.label,
      ttlSeconds,
      rateLimitNamespace: "tokens",
      authMethod: auth.authMethod,
      auditScope: scope,
      successStatus: 201,
      errorMode: "swallow",
      successAuditExtras: { scopes: body.scopes },
      invalidScopeOpts: { auditReason: "invalid_scope" },
      missingPepperOpts: { auditReason: "misconfigured" },
      services: {
        issueToken: services.issueToken,
        // Rate limit already handled in the head; skip inside helper.
      },
    });
  });

  // POST /v1/tokens/:tokenId/renew — self-renew or admin-rotate (C-Server-2)
  v1.post("/tokens/:tokenId/renew", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = auth.ip;
    const scope = auth.scopes.join(" ");
    const tokenId = c.req.param("tokenId");

    // Authorization: self OR admin
    const isSelf = auth.tokenId !== undefined && auth.tokenId === tokenId;
    const isAdmin = auth.scopes.includes("dovecote:admin");
    if (!isSelf && !isAdmin) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "forbidden",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "forbidden", error_description: "Cannot renew another token without dovecote:admin" },
        403
      );
    }

    // Rate limit
    const rl = await services.checkRateLimit(env.OAUTH_KV, ip, "tokens");
    if (!rl.allowed) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "rate_limited",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" }
      );
    }

    // Parse body (optional)
    let rawBody: unknown = {};
    try {
      const text = await c.req.text();
      if (text.length > 0) rawBody = JSON.parse(text);
    } catch {
      return c.json(
        { error: "invalid_request", error_description: "Invalid JSON body" },
        400
      );
    }
    const parsed = tokenRenewRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = describeFirstIssue(parsed.error);
      return c.json({ error: "invalid_request", error_description: msg }, 400);
    }
    const body = parsed.data;

    // Read old metadata
    const getMeta =
      services.getTokenMetadataByTokenId ?? _getTokenMetadataByTokenId;
    const oldMeta = await getMeta(tokenId, env);
    if (!oldMeta) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "not_found",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "not_found", error_description: "Token not found" },
        404
      );
    }

    if (oldMeta.expiresAt - oldMeta.createdAt <= OIDC_TOKEN_TTL_SECONDS * 1000) {
      writeAudit(env, ctx, {
        event: "token.issue",
        ok: false,
        reason: "not_renewable",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "forbidden", error_description: "Tokens from an OIDC exchange cannot be renewed" },
        403
      );
    }

    const ttlSeconds = body.expiresIn ? expiresInToSeconds(body.expiresIn) : undefined;
    const deleteFn = services.deleteTokenEntries ?? _deleteTokenEntries;

    return issueTokenFlow(c, {
      env,
      ctx,
      ip,
      userId: oldMeta.userId,
      scopes: oldMeta.scopes,
      label: oldMeta.label,
      ttlSeconds,
      rateLimitNamespace: "tokens",
      authMethod: auth.authMethod,
      auditScope: scope,
      successStatus: 201,
      errorMode: "swallow",
      suppressErrorAudit: true,
      unknownAuditTokenId: tokenId,
      successAuditExtras: { scopes: oldMeta.scopes },
      // Post-issue: delete old token (RACE-SAFE: new persisted before delete).
      onIssued: async () => {
        await deleteFn(oldMeta, env);
      },
      services: {
        issueToken: services.issueToken,
        // Rate limit already handled in the head; skip inside helper.
      },
    });
  });

  // DELETE /v1/tokens/:tokenId — admin-gated revocation (C2.5.b)
  v1.delete("/tokens/:tokenId", async (c) => {
    const auth = c.get("auth");
    const env = c.env;
    const ctx = c.executionCtx as ExecutionContext;
    const ip = auth.ip;
    const scope = auth.scopes.join(" ");
    const tokenId = c.req.param("tokenId");

    if (!auth.scopes.includes("dovecote:admin")) {
      writeAudit(env, ctx, {
        event: "token.revoke",
        ok: false,
        reason: "forbidden",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "forbidden", error_description: "Missing scope: dovecote:admin" },
        403
      );
    }

    const rl = await services.checkRateLimit(env.OAUTH_KV, ip, "tokens");
    if (!rl.allowed) {
      writeAudit(env, ctx, {
        event: "token.revoke",
        ok: false,
        reason: "rate_limited",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "rate_limited", error_description: "Too many requests" },
        429,
        { "Retry-After": "60" }
      );
    }

    try {
      const result = await services.revokeToken({ tokenId, env }, env);
      writeAudit(env, ctx, {
        event: "token.revoke",
        ok: true,
        ...(result.revoked ? {} : { reason: "not_found" }),
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        {
          revoked: result.revoked,
          tokenId,
          notice: "May remain usable for up to 60 seconds",
        },
        200
      );
    } catch (_err) {
      writeAudit(env, ctx, {
        event: "token.revoke",
        ok: false,
        reason: "internal_error",
        tokenId,
        authMethod: auth.authMethod,
        ip,
        scope,
      });
      return c.json(
        { error: "internal_error", error_description: "internal error" },
        500
      );
    }
  });

  return v1;
}

// Default-wired instance used in production (mounted by src/index.ts).
const v1 = createV1App({
  sendNotification: _sendNotification,
  listChannels: _listChannels,
  issueToken: _issueToken,
  revokeToken: _revokeToken,
  checkRateLimit: _checkRateLimit,
  getTokenMetadataByTokenId: _getTokenMetadataByTokenId,
  deleteTokenEntries: _deleteTokenEntries,
  listUserTokens: _listUserTokens,
  listAllTokens: _listAllTokens,
});

export default v1;
