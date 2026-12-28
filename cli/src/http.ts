import { CliError, ExitCode } from "./exit-codes.ts";
import {
  type CliConfig,
  type ActiveToken,
  configPath as defaultConfigPath,
  readConfig,
  writeConfig,
  resolveActiveToken,
} from "./config.ts";

export interface RequestOptions {
  method?: string;
  path: string;
  body?: unknown;
  /** Override default 30s timeout in ms. */
  timeoutMs?: number;
  /** When true, skip bearer auto-attach + auto-renew. Used for /health. */
  noAuth?: boolean;
  /**
   * When true, still attach the bearer but never auto-renew first. Used by the
   * revoking DELETEs: a renew would replace the token being revoked.
   */
  skipRenew?: boolean;
  /** Extra headers to merge in. */
  headers?: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  body: string;
  json: <T = unknown>() => T;
}

/**
 * Auto-renew threshold: 14 days in milliseconds.
 */
export const AUTO_RENEW_THRESHOLD_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Default request timeout. Per plan D-G.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Re-reads of the config after a rejected renew, and the pause between them. */
const RENEW_REREAD_ATTEMPTS = 5;
const RENEW_REREAD_INTERVAL_MS = 100;

/**
 * Fallback for statuses a command has no specific handling for: 401 exits as
 * unauthorized, any other non-2xx as a failed request. Throws a CliError so
 * main() prints it to stderr and exits with its code; returns on 2xx.
 * Call it after the command's own handling of 400/403/404/5xx.
 */
export function assertSuccessStatus(res: HttpResponse, what: string): void {
  if (res.status >= 200 && res.status < 300) return;
  if (res.status === 401) {
    throw new CliError(
      ExitCode.TOKEN_EXPIRED,
      "Session expired; run `dovecote auth login`"
    );
  }
  throw new CliError(ExitCode.UPSTREAM, `${what} failed: HTTP ${res.status}`);
}

/**
 * Thrown when a 2xx response's headers arrived but its body could not be read
 * (timeout or network failure). The server has probably acted on the request,
 * so callers that retry must not resend it. Exit code is the timeout code.
 */
export class ResponseBodyError extends CliError {
  constructor(public readonly status: number, message: string) {
    super(ExitCode.UPSTREAM, message);
    this.name = "ResponseBodyError";
  }
}

export interface HttpClientDeps {
  /** Server base URL (no trailing slash). */
  serverUrl: string;
  /** Current config (read-only snapshot). */
  config: CliConfig | null;
  /** Where to write the updated config after a successful auto-renew. */
  configPath?: string;
  /** Environment variables (for DOVECOTE_TOKEN resolution). */
  env?: NodeJS.ProcessEnv;
  /** Override fetch (for tests). */
  fetchImpl?: typeof fetch;
  /** Override Date.now (for tests). */
  now?: () => number;
  /** Per-request timeout in ms when a request sets none (default 30s). Not applied to auto-renew. */
  defaultTimeoutMs?: number;
  /** Where warnings go (default process.stderr). */
  stderr?: (s: string) => void;
}

/**
 * Build a CLI HTTP client. Each request:
 *   1. If config-sourced token AND expiresAt - now < threshold → try renew once
 *      (failures are swallowed; original request still fires).
 *   2. Attaches `Authorization: Bearer <token>` (unless noAuth).
 *   3. AbortController for timeoutMs (default 30s).
 *   4. Maps 401 expired_token → CliError(ExitCode.TOKEN_EXPIRED).
 */
export function createHttpClient(deps: HttpClientDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  let currentConfig: CliConfig | null = deps.config;
  // Only a config for this same server may supply a replacement token.
  const startServerUrl = deps.config?.serverUrl;

  async function request(opts: RequestOptions): Promise<HttpResponse> {
    // Auto-renew step (only for config-sourced tokens, not env-sourced).
    if (!opts.noAuth && !opts.skipRenew) {
      await maybeAutoRenew();
    }

    const active: ActiveToken | null = opts.noAuth
      ? null
      : resolveActiveToken(currentConfig, deps.env ?? process.env);

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    };
    if (active && !opts.noAuth) {
      headers["Authorization"] = `Bearer ${active.token}`;
    }

    const ctrl = new AbortController();
    const timeoutMs = opts.timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response | undefined;
    let body: string;
    try {
      res = await fetchImpl(`${deps.serverUrl}${opts.path}`, {
        method: opts.method ?? "GET",
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
      });
      // The timer keeps running until the body is read: a server that sends
      // headers and then stalls must still time out.
      body = await res.text();
    } catch (e: any) {
      const timedOut = !!e && (e.name === "AbortError" || ctrl.signal.aborted);
      const status = res?.status;
      if (status !== undefined && status >= 200 && status < 300) {
        throw new ResponseBodyError(
          status,
          timedOut
            ? `Server replied HTTP ${status} but the response body was not fully read within ${timeoutMs}ms: ${opts.path}; the request may already have been processed`
            : `Network error: ${e?.message ?? e}`
        );
      }
      if (timedOut) {
        throw new CliError(
          ExitCode.UPSTREAM,
          `Request timed out after ${timeoutMs}ms: ${opts.path}`
        );
      }
      throw new CliError(
        ExitCode.UPSTREAM,
        `Network error: ${e?.message ?? e}`
      );
    } finally {
      clearTimeout(timer);
    }

    const response: HttpResponse = {
      status: res.status,
      headers: res.headers,
      body,
      json: <T = unknown>() => JSON.parse(body) as T,
    };

    // 401 expired_token → exit 9 with source-aware message.
    if (res.status === 401) {
      try {
        const parsed = JSON.parse(body) as any;
        if (parsed?.error_description === "expired_token") {
          if (active?.source === "env") {
            throw new CliError(
              ExitCode.TOKEN_EXPIRED,
              "Token from DOVECOTE_TOKEN has expired; rotate the value or run `dovecote auth login`"
            );
          }
          throw new CliError(
            ExitCode.TOKEN_EXPIRED,
            "Session expired; run `dovecote auth login`"
          );
        }
      } catch (e) {
        if (e instanceof CliError) throw e;
        // Not JSON or unrelated 401 — fall through and return response.
      }
    }

    return response;
  }

  async function maybeAutoRenew(): Promise<void> {
    const active = resolveActiveToken(currentConfig, deps.env ?? process.env);
    if (!active) return;
    if (active.source !== "config") return;
    if (active.expiresAt === undefined || active.tokenId === undefined) return;
    const remaining = active.expiresAt - now();
    if (remaining >= AUTO_RENEW_THRESHOLD_MS) return;

    try {
      const renewCtrl = new AbortController();
      const renewTimer = setTimeout(() => renewCtrl.abort(), 30_000);
      const res = await fetchImpl(
        `${deps.serverUrl}/v1/tokens/${active.tokenId}/renew`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${active.token}`,
            Accept: "application/json",
          },
          signal: renewCtrl.signal,
        }
      );
      if (res.status === 401 || res.status === 404) {
        clearTimeout(renewTimer);
        // Another process may have renewed first, invalidating our token.
        await adoptConcurrentRenewal(active.tokenId);
        return;
      }
      if (!res.ok) {
        clearTimeout(renewTimer);
        return; // swallow non-2xx
      }
      // Timer stays armed through the body read; abort rejects res.text().
      let text: string;
      try {
        text = await res.text();
      } finally {
        clearTimeout(renewTimer);
      }
      const parsed = JSON.parse(text) as {
        token: string;
        tokenId: string;
        userId?: string;
        scopes: string[];
        expiresAt: number;
        label?: string;
      };
      // Rewrite config: replace tokens[0] with the new one.
      if (currentConfig) {
        const newToken = {
          tokenId: parsed.tokenId,
          token: parsed.token,
          userId: parsed.userId ?? active.userId ?? "",
          scopes: parsed.scopes,
          expiresAt: parsed.expiresAt,
          ...(parsed.label ? { label: parsed.label } : {}),
        };
        currentConfig = {
          ...currentConfig,
          tokens: [newToken],
        };
        try {
          await writeConfig(currentConfig, deps.configPath);
        } catch (e: any) {
          // Config write failure shouldn't abort the main request, but the
          // next run would fail with the old (now invalidated) token.
          const path = deps.configPath ?? defaultConfigPath(deps.env ?? process.env);
          const warn = deps.stderr ?? ((m: string) => process.stderr.write(m));
          warn(
            `Warning: token was renewed but the new token could not be saved to ${path} ` +
              `(${e?.message ?? e}); the next run will need \`dovecote auth login\`\n`
          );
        }
      }
    } catch {
      // Renew network/5xx failure swallowed — original request proceeds.
    }
  }

  /**
   * Re-read the config file looking for a token another process renewed and
   * wrote back. Adopt it only if its tokenId differs from ours and it belongs
   * to the same server this process started with.
   */
  async function adoptConcurrentRenewal(ownTokenId: string): Promise<void> {
    for (let i = 0; i < RENEW_REREAD_ATTEMPTS; i++) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, RENEW_REREAD_INTERVAL_MS));
      }
      let fresh: CliConfig | null;
      try {
        fresh = await readConfig(deps.configPath);
      } catch {
        continue; // unreadable or mid-write; try again
      }
      const t = fresh?.tokens[0];
      if (fresh && t && t.tokenId !== ownTokenId && fresh.serverUrl === startServerUrl) {
        currentConfig = fresh;
        return;
      }
    }
  }

  return {
    request,
    /** Test/inspection: returns the live in-memory config snapshot. */
    getConfig: () => currentConfig,
  };
}
