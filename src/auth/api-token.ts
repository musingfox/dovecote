import type { AuthCtx, AuthMethod } from "./ctx";
import { SCOPES_SUPPORTED, type ScopeSupported } from "./scopes";
import type { Env } from "../types";

/**
 * Token prefix as per D1
 */
export const TOKEN_PREFIX = "dvct_";

/**
 * Token ID length in bytes (8 bytes → base64url ~11 chars)
 */
const TOKEN_ID_BYTES = 8;

/**
 * Token body length in bytes (24 random bytes → base64url ~32 chars)
 */
const TOKEN_BODY_BYTES = 24;

/**
 * Default TTL in seconds: 90 days = 7_776_000 seconds
 */
export const DEFAULT_TTL_SECONDS = 7_776_000;

/**
 * Maximum TTL in seconds: 90 days = 7_776_000 seconds
 */
export const MAX_TTL_SECONDS = 7_776_000;

/**
 * KV namespace prefix for API tokens (by tokenId)
 */
export const KV_NAMESPACE = "apitoken:";

/**
 * KV namespace prefix for token hash index (by hash)
 */
export const KV_HASH_NAMESPACE = "apitoken_hash:";

/**
 * KV namespace prefix for per-user token-id index. Layout:
 *   apitoken_user:<userId>:<tokenId> -> ""
 *
 * Enables O(scan) per-user listing via `KV.list({prefix:"apitoken_user:<userId>:"})`
 * without scanning the entire `apitoken:` namespace. Index values are empty —
 * the canonical metadata still lives at `apitoken:<tokenId>`.
 */
export const KV_USER_NAMESPACE = "apitoken_user:";

/**
 * Error: any scope is not in SCOPES_SUPPORTED
 */
export class InvalidScopeError extends Error {
  constructor(scope: string) {
    super(`Invalid scope: ${scope}`);
    this.name = "InvalidScopeError";
  }
}

/**
 * Error: HMAC_PEPPER is missing from env
 */
export class MissingPepperError extends Error {
  constructor() {
    super("HMAC_PEPPER is not configured");
    this.name = "MissingPepperError";
  }
}

/**
 * Error: KV write operation rejected
 */
export class KVWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KVWriteError";
  }
}

/**
 * Lifetime of a token minted from an OIDC identity. Renewal refuses tokens this
 * short-lived, so the holder has to prove its identity again instead.
 */
export const OIDC_TOKEN_TTL_SECONDS = 900;

/**
 * Metadata stored in KV for each token
 */
export interface TokenMetadata {
  tokenId: string;
  userId: string;
  scopes: string[];
  hash: string;
  createdAt: number;
  expiresAt: number;
  label?: string;
  /**
   * Set (ms) on the apitoken:<id> record when revocation has begun but not
   * finished. A marked record counts as absent for every reader; it stays only
   * so a retry can find the hash and user-index keys to finish deleting.
   */
  revokedAt?: number;
}

/**
 * Result of issueToken
 */
export interface IssueResult {
  token: string;
  tokenId: string;
  expiresAt: number;
}

/**
 * Verify result: AuthCtx or null (not found/invalid/expired)
 * @deprecated Use VerifyOutcome instead.
 */
export type VerifyResult = AuthCtx | null;

/**
 * Discriminated outcome from verifyToken.
 * - `valid`: token found, hash matches, not expired; AuthCtx attached
 * - `expired`: token found in KV but expiresAt <= now; tokenId/userId/scopes surfaced for audit
 * - `invalid`: bad prefix or not present in KV (no metadata available)
 */
export type VerifyOutcome =
  | { kind: "valid"; auth: AuthCtx }
  | { kind: "expired"; tokenId: string; userId: string; scopes: string[] }
  | { kind: "invalid" };

/**
 * Result of revokeToken
 */
export interface RevokeResult {
  revoked: boolean;
}

/**
 * Timing-safe string comparison for constant-time hash verification.
 * Prevents timing attacks on hash comparison.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) {
    r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return r === 0;
}

/**
 * Generate a URL-safe base64-encoded random string. Exported so other auth
 * carve-outs (e.g. device-code flow) can share the entropy primitive.
 */
export function generateRandomBase64Url(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

/**
 * Convert Uint8Array to base64url-encoded string.
 */
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Compute HMAC-SHA256 hash using Web Crypto API.
 * Returns hex-encoded hash string.
 */
async function computeHmacSha256(pepper: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(pepper);
  const dataData = encoder.encode(data);

  const key = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: { name: "SHA-256" } },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign("HMAC", key, dataData);
  const signatureBytes = new Uint8Array(signature);
  let hex = "";
  for (let i = 0; i < signatureBytes.length; i++) {
    const byte = signatureBytes[i]!.toString(16);
    hex += byte.length === 1 ? "0" + byte : byte;
  }
  return hex;
}

/**
 * Issue a new API token.
 * 
 * @param params - Issue parameters
 * @param params.userId - User ID to bind the token to
 * @param params.scopes - List of scopes to grant
 * @param params.label - Optional label for the token
 * @param params.ttlSeconds - Optional TTL in seconds (default: 7_776_000, max: 7_776_000)
 * @param params.env - Environment with OAUTH_KV and HMAC_PEPPER
 * @param params.now - Current timestamp in milliseconds (default: Date.now())
 * @returns IssueResult with token, tokenId, and expiresAt
 * @throws InvalidScopeError - if any scope is not in SCOPES_SUPPORTED
 * @throws MissingPepperError - if HMAC_PEPPER is not set in env
 * @throws KVWriteError - if KV put operation fails
 */
export async function issueToken(
  params: {
    userId: string;
    scopes: string[];
    label?: string;
    ttlSeconds?: number;
  },
  env: Env,
  now: number = Date.now()
): Promise<IssueResult> {
  // Validate scopes
  for (const scope of params.scopes) {
    if (!SCOPES_SUPPORTED.includes(scope as ScopeSupported)) {
      throw new InvalidScopeError(scope);
    }
  }

  // Check for HMAC_PEPPER
  if (!env.HMAC_PEPPER) {
    throw new MissingPepperError();
  }

  // Generate tokenId (8 bytes → ~11 base64url chars)
  const tokenId = generateRandomBase64Url(TOKEN_ID_BYTES);

  // Generate token body (24 bytes → ~32 base64url chars)
  const tokenBody = generateRandomBase64Url(TOKEN_BODY_BYTES);

  // Full token: dvct_ + body
  const token = TOKEN_PREFIX + tokenBody;

  // Compute hash: HMAC-SHA256(HMAC_PEPPER, fullToken)
  const hash = await computeHmacSha256(env.HMAC_PEPPER, token);

  // Calculate expiresAt in MILLISECONDS (per D7: now + 7776000000)
  const ttlSeconds = Math.min(params.ttlSeconds ?? DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS);
  const expiresAt = now + ttlSeconds * 1000;

  // Build metadata
  const metadata: TokenMetadata = {
    tokenId,
    userId: params.userId,
    scopes: params.scopes,
    hash,
    createdAt: now,
    expiresAt,
    label: params.label,
  };

  // Persist to KV under TWO keys:
  // 1. apitoken:<tokenId> - for issue/revoke operations (by tokenId)
  // 2. apitoken_hash:<hash> - for verify operations (by hash, for O(1) lookup)
  const kvKeyTokenId = KV_NAMESPACE + tokenId;
  const kvKeyHash = KV_HASH_NAMESPACE + hash;

  // Per-user index entry: apitoken_user:<userId>:<tokenId> -> "" (empty value).
  // Same TTL — expires alongside the canonical record so the index stays in sync.
  const kvKeyUserIndex = KV_USER_NAMESPACE + params.userId + ":" + tokenId;

  try {
    await env.OAUTH_KV.put(kvKeyTokenId, JSON.stringify(metadata), {
      expirationTtl: ttlSeconds,
    });
    await env.OAUTH_KV.put(kvKeyHash, JSON.stringify(metadata), {
      expirationTtl: ttlSeconds,
    });
    await env.OAUTH_KV.put(kvKeyUserIndex, "", {
      expirationTtl: ttlSeconds,
    });
  } catch (e) {
    throw new KVWriteError(`Failed to persist token to KV: ${(e as Error).message}`);
  }

  return {
    token,
    tokenId,
    expiresAt,
  };
}

/**
 * Verify a presented bearer token.
 *
 * Returns a discriminated VerifyOutcome so callers (middleware) can map
 * "invalid" vs "expired" to distinct OAuth 2.0 error_description slugs.
 *
 * No KV writes are performed on expiry — lazy cleanup is out of scope.
 *
 * @param token - The raw bearer token string (e.g. "dvct_…")
 * @param env - Environment with OAUTH_KV and HMAC_PEPPER
 * @param now - Current timestamp in milliseconds (default: Date.now())
 * @returns VerifyOutcome ({kind:"valid"|"expired"|"invalid"})
 * @throws KVWriteError - if KV read operation fails (infrastructure error)
 */
export async function verifyToken(
  token: string,
  env: Env,
  now: number = Date.now()
): Promise<VerifyOutcome> {
  // Check prefix — no KV read on malformed tokens
  if (!token.startsWith(TOKEN_PREFIX)) {
    return { kind: "invalid" };
  }

  // Compute hash of presented token
  const tokenHash = await computeHmacSha256(env.HMAC_PEPPER, token);

  // Look up by hash for O(1) verification
  const kvKeyHash = KV_HASH_NAMESPACE + tokenHash;
  let metadataStr: any;
  try {
    metadataStr = await env.OAUTH_KV.get(kvKeyHash, "json");
  } catch (e) {
    throw new KVWriteError(`Failed to read token from KV: ${(e as Error).message}`);
  }

  if (!metadataStr) {
    // Token not found or hash doesn't match any token
    return { kind: "invalid" };
  }

  const metadata = metadataStr as TokenMetadata;

  // Check expiration (expiresAt is in MILLISECONDS, per D7)
  // expiresAt === now is treated as expired (off-by-one safety)
  if (metadata.expiresAt <= now) {
    return {
      kind: "expired",
      tokenId: metadata.tokenId,
      userId: metadata.userId,
      scopes: metadata.scopes,
    };
  }

  // Revocation marks the id record first, so a revoke that died after that
  // step must not leave the bearer usable. A missing id record is not a mark.
  let idRecord: TokenMetadata | null;
  try {
    idRecord = (await env.OAUTH_KV.get(KV_NAMESPACE + metadata.tokenId, "json")) as TokenMetadata | null;
  } catch (e) {
    throw new KVWriteError(`Failed to read token from KV: ${(e as Error).message}`);
  }
  if (idRecord?.revokedAt !== undefined) {
    return { kind: "invalid" };
  }

  // Valid token found
  return {
    kind: "valid",
    auth: {
      userId: metadata.userId,
      scopes: metadata.scopes,
      tokenId: metadata.tokenId,
      authMethod: "api_token" as AuthMethod,
      ip: "unknown", // Per C2.2.b spec; middleware enriches in PR-C
      ...(metadata.label !== undefined ? { label: metadata.label } : {}),
    },
  };
}

/**
 * Read a token's metadata by tokenId. Returns null if absent or if revocation
 * has begun (see TokenMetadata.revokedAt).
 * Used by the renew handler to copy userId/scopes/label into the new token.
 */
export async function getTokenMetadataByTokenId(
  tokenId: string,
  env: Env
): Promise<TokenMetadata | null> {
  const kvKey = KV_NAMESPACE + tokenId;
  const raw = await env.OAUTH_KV.get(kvKey, "json");
  if (!raw) return null;
  const record = raw as TokenMetadata;
  if (record.revokedAt !== undefined) return null;
  return record;
}

/**
 * The record of the dvct token an OAuth grant is bound to, or null when the
 * grant no longer counts: no tokenId in its props (grants made before the
 * binding), the record is gone (revoked), expired, or owned by another user.
 * /mcp and token refresh both apply this one rule.
 */
export async function getLiveBoundToken(
  tokenId: unknown,
  userId: string,
  env: Env
): Promise<TokenMetadata | null> {
  if (typeof tokenId !== "string") return null;
  const record = await getTokenMetadataByTokenId(tokenId, env);
  if (!record || record.expiresAt <= Date.now() || record.userId !== userId) return null;
  return record;
}

/**
 * Shape returned to the GET /v1/tokens endpoint. Excludes `hash` so it cannot
 * be re-serialized into the response.
 */
export interface PublicTokenSummary {
  tokenId: string;
  userId: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number;
  label?: string;
}

export interface TokenListResult {
  tokens: PublicTokenSummary[];
  truncated: boolean;
}

const LIST_LIMIT = 1000;

function toSummary(meta: TokenMetadata): PublicTokenSummary {
  return {
    tokenId: meta.tokenId,
    userId: meta.userId,
    scopes: meta.scopes,
    createdAt: meta.createdAt,
    expiresAt: meta.expiresAt,
    ...(meta.label !== undefined ? { label: meta.label } : {}),
  };
}

/**
 * List tokens owned by a specific user via the per-user index
 * (apitoken_user:<userId>:<tokenId>). Strips `hash` before returning.
 *
 * Tokens whose canonical record is missing or expired are silently dropped —
 * the index can lag the canonical TTL or be stale post-revoke.
 */
export async function listUserTokens(
  userId: string,
  env: Env,
  now: number = Date.now()
): Promise<TokenListResult> {
  const indexPrefix = KV_USER_NAMESPACE + userId + ":";
  const listed = await env.OAUTH_KV.list({ prefix: indexPrefix, limit: LIST_LIMIT });
  const indexKeys = (listed.keys as { name: string }[]).map((k) => k.name);
  // Parallelize KV.get across all index entries. CF Workers KV permits
  // concurrent reads; individual `get` rejection propagates and surfaces as
  // KVWriteError to the caller (preserving prior throw-on-failure behavior).
  const records = await Promise.all(
    indexKeys.map((indexKey) => {
      const tokenId = indexKey.slice(indexPrefix.length);
      return env.OAUTH_KV.get(KV_NAMESPACE + tokenId, "json") as Promise<
        TokenMetadata | null
      >;
    })
  );
  const summaries = records
    .filter((m): m is TokenMetadata => m !== null && m.revokedAt === undefined && m.expiresAt > now)
    .map(toSummary);
  summaries.sort((a, b) => b.createdAt - a.createdAt);
  return { tokens: summaries, truncated: !listed.list_complete };
}

/**
 * List every token in the system. Used by the admin path of GET /v1/tokens.
 *
 * Scans the canonical `apitoken:` prefix (NOT `apitoken_user:`) so that
 * pre-backfill historical tokens are still surfaced for admins.
 */
export async function listAllTokens(
  env: Env,
  now: number = Date.now()
): Promise<TokenListResult> {
  const listed = await env.OAUTH_KV.list({ prefix: KV_NAMESPACE, limit: LIST_LIMIT });
  // Defense-in-depth filter for `apitoken_hash:` / `apitoken_user:` prefixes
  // that share leading substring with `apitoken:`. (The KV_NAMESPACE
  // startsWith check is implied by the list prefix, so only the underscore
  // exclusion is needed here.)
  const canonicalKeys = (listed.keys as { name: string }[])
    .map((k) => k.name)
    .filter((name) => !name.startsWith("apitoken_"));
  // Parallelize KV.get across all canonical keys. CF Workers KV permits
  // concurrent reads; individual `get` rejection propagates and surfaces as
  // KVWriteError to the caller (preserving prior throw-on-failure behavior).
  const records = await Promise.all(
    canonicalKeys.map(
      (key) => env.OAUTH_KV.get(key, "json") as Promise<TokenMetadata | null>
    )
  );
  const summaries = records
    .filter((m): m is TokenMetadata => m !== null && m.revokedAt === undefined && m.expiresAt > now)
    .map(toSummary);
  summaries.sort((a, b) => b.createdAt - a.createdAt);
  return { tokens: summaries, truncated: !listed.list_complete };
}

/**
 * Remove a token's three KV entries in an order that a retry can always finish:
 *   1. overwrite apitoken:<id> with the same record plus `revokedAt` (same
 *      remaining TTL) — from here every reader treats the token as gone;
 *   2. delete apitoken_hash:<hash> (bearer verification);
 *   3. delete apitoken_user:<userId>:<id> (listing index; KV.delete is a no-op
 *      when absent, e.g. pre-backfill tokens);
 *   4. delete apitoken:<id> last — it is how a retry finds the other keys.
 *      Best effort only (see below); its failure does not throw.
 * A failure at steps 1-3 throws; the state left behind is completed by calling
 * this again (revokeToken keys off the marked record).
 */
async function removeTokenKeys(meta: TokenMetadata, env: Env): Promise<void> {
  const now = Date.now();
  const marked: TokenMetadata = { ...meta, revokedAt: meta.revokedAt ?? now };
  // KV rejects TTLs under 60s; the marker is dropped by the final delete anyway.
  const ttlSeconds = Math.max(60, Math.ceil((meta.expiresAt - now) / 1000));
  try {
    if (meta.revokedAt === undefined) {
      await env.OAUTH_KV.put(KV_NAMESPACE + meta.tokenId, JSON.stringify(marked), {
        expirationTtl: ttlSeconds,
      });
    }
    await env.OAUTH_KV.delete(KV_HASH_NAMESPACE + meta.hash);
    await env.OAUTH_KV.delete(KV_USER_NAMESPACE + meta.userId + ":" + meta.tokenId);
  } catch (e) {
    throw new KVWriteError(`Failed to delete token from KV: ${(e as Error).message}`);
  }

  // Best effort. Workers KV allows one write per second to the same key and
  // answers 429 beyond that (https://developers.cloudflare.com/kv/api/write-key-value-pairs/,
  // "Limits to KV writes to the same key"). Step 1 just wrote this key, and the
  // docs do not say whether a delete counts, so this delete may be rejected.
  // By now the token is already dead for the bearer and bound-grant paths and
  // its hash and index are gone, so a failure must not fail the revocation:
  // the marked record then lives until its TTL expires or the next revoke
  // clears it.
  try {
    await env.OAUTH_KV.delete(KV_NAMESPACE + meta.tokenId);
  } catch (e) {
    console.warn(
      `token ${meta.tokenId}: revoked, but deleting its marked apitoken record failed: ${(e as Error).message}`
    );
  }
}

/**
 * Delete only the old token entries (apitoken:<id> + apitoken_hash:<hash> +
 * per-user index), given the previously fetched metadata. Caller is responsible
 * for ordering (e.g., renew should persist new keys via issueToken BEFORE
 * calling this). Deletion order: see removeTokenKeys.
 */
export async function deleteTokenEntries(
  meta: TokenMetadata,
  env: Env
): Promise<void> {
  await removeTokenKeys(meta, env);
}

/**
 * Revoke a token by tokenId. Safe to retry after a mid-way failure: a record
 * already marked revoked is finished off and reported as revoked.
 *
 * @param params - Revocation parameters
 * @param params.tokenId - The tokenId to revoke
 * @param params.env - Environment with OAUTH_KV
 * @returns RevokeResult with revoked boolean
 * @throws KVWriteError - if KV write or delete operation fails
 */
export async function revokeToken(
  params: { tokenId: string; env: Env },
  env: Env
): Promise<RevokeResult> {
  // Raw read on purpose: getTokenMetadataByTokenId hides marked records.
  const metadataStr = await env.OAUTH_KV.get(KV_NAMESPACE + params.tokenId, "json");

  if (!metadataStr) {
    // Token not found, nothing to revoke
    return { revoked: false };
  }

  await removeTokenKeys(metadataStr as TokenMetadata, env);

  return {
    revoked: true,
  };
}
