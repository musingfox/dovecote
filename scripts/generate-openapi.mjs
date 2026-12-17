#!/usr/bin/env bun
// Build-time OpenAPI 3.0 generator for dovecote /v1 routes.
// Run via `bun run openapi:gen` — emits `openapi.json` at repo root.
import { OpenApiGeneratorV3, OpenAPIRegistry, extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { parseArgs } from "node:util";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  messageContentSchema,
  notifyRequestSchema as _notifyRequestSchema,
  sendResultSchema as _sendResultSchema,
  channelConfigSchema as _channelConfigSchema,
  channelsListResponseSchema as _channelsListResponseSchema,
} from "../src/contracts/notifications.ts";
import {
  tokenIssueRequestSchema,
  tokenIssueResponseSchema as _tokenIssueResponseSchema,
  tokenRevokeResponseSchema as _tokenRevokeResponseSchema,
  tokenExchangeOidcRequestSchema as _tokenExchangeOidcRequestSchema,
  tokenExchangeCloudflareOidcRequestSchema as _tokenExchangeCloudflareOidcRequestSchema,
  tokenRenewRequestSchema as _tokenRenewRequestSchema,
  tokenListResponseSchema as _tokenListResponseSchema,
} from "../src/contracts/tokens.ts";
import { errorEnvelopeSchema as _errorEnvelopeSchema } from "../src/contracts/errors.ts";
import { healthResponseSchema as _healthResponseSchema } from "../src/contracts/health.ts";
import { MIN_CLIENT_VERSION } from "../src/version.ts";

extendZodWithOpenApi(z);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const { values } = parseArgs({
  options: {
    out: { type: "string" },
  },
  allowPositionals: false,
});

const outPath = values.out ? resolve(values.out) : resolve(repoRoot, "openapi.json");

const registry = new OpenAPIRegistry();

// OpenAPI annotations applied here (not in src/contracts) so production bundle
// stays free of extendZodWithOpenApi.
const errorEnvelopeSchema = _errorEnvelopeSchema.openapi("ErrorEnvelope");

const errorResponse = (description) => ({
  description,
  content: { "application/json": { schema: errorEnvelopeSchema } },
});

const notifyRequestSchema = _notifyRequestSchema.openapi("NotifyRequest");

const tokenIdPathSchema = z.string().min(1).openapi({
  param: { name: "tokenId", in: "path" },
  example: "tkn_01HZ...",
});

const tokenIssueRequestOpenapiSchema = tokenIssueRequestSchema.openapi("TokenIssueRequest");
const tokenExchangeOidcRequestOpenapiSchema = _tokenExchangeOidcRequestSchema.openapi("TokenExchangeOidcRequest");
const tokenExchangeCloudflareOidcRequestOpenapiSchema = _tokenExchangeCloudflareOidcRequestSchema.openapi("TokenExchangeCloudflareOidcRequest");
const tokenRenewRequestOpenapiSchema = _tokenRenewRequestSchema.openapi("TokenRenewRequest");

const sendResultSchema = _sendResultSchema.openapi("SendResult");
const channelConfigSchema = _channelConfigSchema.openapi("ChannelConfig");
// Rebuild channelsListSchema so its array element references the named
// ChannelConfig component (the source schema in src/contracts is annotation-free).
const channelsListSchema = z.object({
  channels: z.array(channelConfigSchema),
}).openapi("ChannelsList");
const tokenIssueResponseSchema = _tokenIssueResponseSchema.openapi("TokenIssueResponse");
const revokeResponseSchema = _tokenRevokeResponseSchema.openapi("RevokeResponse");
const tokenListResponseSchema = _tokenListResponseSchema.openapi("TokenListResponse");
const healthResponseSchema = _healthResponseSchema.openapi("HealthResponse");

const jsonOk = (schema, description = "ok") => ({
  description,
  content: { "application/json": { schema } },
});

// --- Common error responses for /v1 routes ---
const commonAuthErrors = {
  401: errorResponse("Missing or invalid Authorization header"),
  403: errorResponse("Insufficient scope for this resource"),
  500: errorResponse("Internal server error"),
};

const writeValidationErrors = {
  400: errorResponse("Request body failed zod validation"),
};

const notFoundError = {
  404: errorResponse("Resource not found"),
};

const adminRateLimitErrors = {
  429: errorResponse("Rate limit exceeded — Retry-After header indicates retry window"),
  503: errorResponse("Admin token revocation pressure circuit open"),
};

const notifyRateLimitErrors = {
  429: errorResponse("Rate limit exceeded — Retry-After header indicates retry window"),
};

// --- Route registrations ---
registry.registerPath({
  method: "post",
  path: "/v1/notify",
  description: "Send a notification to the configured channel. Requires scope `dovecote:notify`.",
  request: {
    body: { content: { "application/json": { schema: notifyRequestSchema } } },
  },
  responses: {
    200: jsonOk(sendResultSchema, "Notification dispatched"),
    ...writeValidationErrors,
    ...commonAuthErrors,
    404: errorResponse("Unknown channel (`not_found`)"),
    ...notifyRateLimitErrors,
    502: errorResponse("Channel provider refused or failed the send (`upstream_error`)"),
  },
});

registry.registerPath({
  method: "get",
  path: "/v1/channels",
  description: "List configured notification channels. Requires scope `dovecote:notify`.",
  responses: {
    200: jsonOk(channelsListSchema, "Channels listed"),
    ...commonAuthErrors,
  },
});

registry.registerPath({
  method: "get",
  path: "/v1/tokens",
  description:
    "List API tokens. Non-admin callers see their own tokens; admin callers can pass `?userId=` to filter or omit it for all-users listing. Results are sorted by `createdAt` descending, capped at 1000 entries with `truncated:true` when more exist.",
  request: {
    query: z.object({ userId: z.string().optional() }),
  },
  responses: {
    200: jsonOk(tokenListResponseSchema, "Tokens listed"),
    ...commonAuthErrors,
    ...adminRateLimitErrors,
  },
});

registry.registerPath({
  method: "post",
  path: "/v1/tokens",
  description: "Issue a new API token. Requires scope `dovecote:admin`.",
  request: {
    body: { content: { "application/json": { schema: tokenIssueRequestOpenapiSchema } } },
  },
  responses: {
    201: jsonOk(tokenIssueResponseSchema, "Token issued"),
    ...writeValidationErrors,
    ...commonAuthErrors,
    ...adminRateLimitErrors,
  },
});

registry.registerPath({
  method: "delete",
  path: "/v1/tokens/{tokenId}",
  description: "Revoke an API token. Requires scope `dovecote:admin`.",
  request: {
    params: z.object({ tokenId: tokenIdPathSchema }),
  },
  responses: {
    200: jsonOk(revokeResponseSchema, "Token revoked"),
    ...notFoundError,
    ...commonAuthErrors,
    ...adminRateLimitErrors,
  },
});

registry.registerPath({
  method: "post",
  path: "/v1/auth/github-oidc",
  description:
    "Exchange a GitHub Actions OIDC id_token for a dvct_* runtime token. No Authorization header; the id_token is the credential.",
  request: {
    body: { content: { "application/json": { schema: tokenExchangeOidcRequestOpenapiSchema } } },
  },
  responses: {
    201: jsonOk(tokenIssueResponseSchema, "Token issued"),
    400: errorResponse("Invalid JSON body or request body failed zod validation"),
    401: errorResponse("id_token failed verification, or its subject is not trusted"),
    403: errorResponse("repository_owner claim does not match the allowed owner"),
    429: errorResponse("Rate limit exceeded — Retry-After header indicates retry window"),
    500: errorResponse("Internal server error"),
    503: errorResponse("GitHub OIDC or HMAC_PEPPER is not configured on this deployment"),
  },
});

registry.registerPath({
  method: "post",
  path: "/v1/auth/cloudflare-oidc",
  description:
    "Exchange the JWT from a Cloudflare Worker's oidc_tokens binding for a dvct_* runtime token. No Authorization header; the id_token is the credential.",
  request: {
    body: { content: { "application/json": { schema: tokenExchangeCloudflareOidcRequestOpenapiSchema } } },
  },
  responses: {
    201: jsonOk(tokenIssueResponseSchema, "Token issued"),
    400: errorResponse("Invalid JSON body or request body failed zod validation"),
    401: errorResponse("id_token failed verification"),
    403: errorResponse("The Worker is not on the allowlist"),
    429: errorResponse("Rate limit exceeded — Retry-After header indicates retry window"),
    500: errorResponse("Internal server error"),
    503: errorResponse("Cloudflare OIDC or HMAC_PEPPER is not configured on this deployment"),
  },
});

// OpenApiSurfaceSync: /v1/auth/whoami (new surface after trimming device+general-oidc).
// Uses 401/500 only (no admin gate, like exchange carve-outs).
const whoamiResponseSchema = z
  .object({
    userId: z.string(),
    tokenId: z.string(),
    scopes: z.array(z.string()),
    expiresAt: z.number().int(),
  })
  .openapi("WhoamiResponse");

registry.registerPath({
  method: "get",
  path: "/v1/auth/whoami",
  description: "Return the dvct_* bearer identity (userId, scopes, tokenId, expiry).",
  responses: {
    200: jsonOk(whoamiResponseSchema, "Identity returned"),
    401: errorResponse("Missing or invalid Authorization header"),
    500: errorResponse("Internal server error"),
  },
});

registry.registerPath({
  method: "post",
  path: "/v1/tokens/{tokenId}/renew",
  description:
    "Renew a dvct_* token. Self-renew (own tokenId) requires no admin scope; admin can renew any tokenId. Tokens from an OIDC exchange cannot be renewed (403).",
  request: {
    params: z.object({ tokenId: tokenIdPathSchema }),
    body: { content: { "application/json": { schema: tokenRenewRequestOpenapiSchema } } },
  },
  responses: {
    201: jsonOk(tokenIssueResponseSchema, "Token renewed"),
    ...writeValidationErrors,
    ...commonAuthErrors,
    ...notFoundError,
    ...adminRateLimitErrors,
  },
});

registry.registerPath({
  method: "get",
  path: "/health",
  description: "Public health probe — returns service status and minimum client version.",
  responses: {
    200: jsonOk(healthResponseSchema, "Service healthy"),
  },
});

// --- Generate ---
const generator = new OpenApiGeneratorV3(registry.definitions);
const doc = generator.generateDocument({
  openapi: "3.0.0",
  info: {
    title: "dovecote",
    version: MIN_CLIENT_VERSION,
  },
});

// --- Required schema verification (exit non-zero if any missing) ---
const requiredPaths = [
  "/v1/notify",
  "/v1/channels",
  "/v1/tokens",
  "/v1/tokens/{tokenId}",
  "/v1/tokens/{tokenId}/renew",
  "/v1/auth/github-oidc",
  "/v1/auth/cloudflare-oidc",
  "/v1/auth/whoami",
  "/health",
];
const emittedPaths = Object.keys(doc.paths ?? {});
const missing = requiredPaths.filter((p) => !emittedPaths.includes(p));
if (missing.length > 0) {
  console.error(`openapi:gen — missing required paths: ${missing.join(", ")}`);
  process.exit(1);
}

const requiredSchemas = [
  "ErrorEnvelope",
  "NotifyRequest",
  "SendResult",
  "ChannelConfig",
  "ChannelsList",
  "TokenIssueRequest",
  "TokenIssueResponse",
  "TokenExchangeOidcRequest",
  "TokenRenewRequest",
  "TokenListResponse",
  "RevokeResponse",
  "HealthResponse",
  "WhoamiResponse",
];
const emittedSchemas = Object.keys(doc.components?.schemas ?? {});
const missingSchemas = requiredSchemas.filter((s) => !emittedSchemas.includes(s));
if (missingSchemas.length > 0) {
  console.error(`openapi:gen — missing required component schemas: ${missingSchemas.join(", ")}`);
  process.exit(1);
}

// --- Write deterministic output ---
const serialized = JSON.stringify(doc, null, 2) + "\n";
await Bun.write(outPath, serialized);
console.log(`openapi:gen — wrote ${outPath} (${emittedPaths.length} paths, ${emittedSchemas.length} schemas)`);
