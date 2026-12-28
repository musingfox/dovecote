import type { CmdCtx } from "../../main.ts";
import { CliError, ExitCode } from "../../exit-codes.ts";
import { parseCommandArgs } from "../../argv.ts";
import {
  configPath as defaultConfigPath,
  readConfig,
  writeConfig,
  resolveServerUrl,
  type CliConfig,
} from "../../config.ts";

export interface LoginDeps {
  /** Injectable reader for the pasted token (defaults to process.stdin). Used by tests. */
  readStdin?: () => Promise<string>;
  /** TTY check override. Used by tests. */
  isTTY?: boolean;
}

const AUTH_LOGIN_HELP = `Usage: dovecote auth login [options]

Reads a dvct_* token from stdin and stores it.

Options:
  --server-url <url>   Override server URL
  --token              Accepted for compatibility; stdin is always read
  --help, -h           Show this help
`;

export async function runAuthLogin(
  ctx: CmdCtx,
  deps: LoginDeps = {}
): Promise<number> {
  if (ctx.argv.includes("--help") || ctx.argv.includes("-h")) {
    ctx.stdout(AUTH_LOGIN_HELP);
    return ExitCode.OK;
  }

  const { values } = parseCommandArgs(ctx.argv, {
    "server-url": { type: "string" },
    "token": { type: "boolean" },
  });

  // Tolerate outdated schema during login (the whole point is to refresh it).
  let existing: CliConfig | null = null;
  try {
    existing = await readConfig(ctx.configPath);
  } catch (e) {
    if (!(e instanceof CliError && e.code === ExitCode.NO_CONFIG)) throw e;
    // Stale schema → behave as if no config.
  }
  const serverUrl =
    (values["server-url"] as string | undefined) ??
    resolveServerUrl(existing, ctx.env);

  return runTokenLogin(ctx, deps, { serverUrl });
}

interface TokenLoginOpts {
  serverUrl: string;
}

async function runTokenLogin(
  ctx: CmdCtx,
  deps: LoginDeps,
  opts: TokenLoginOpts,
): Promise<number> {
  // Reading runs to EOF, so an interactive user must be told to end with Ctrl-D.
  if (deps.isTTY ?? process.stdin.isTTY === true) {
    ctx.stderr("Paste a dvct_* token, then press Ctrl-D:\n");
  }
  const raw = await (deps.readStdin ?? (async () => {
    let data = "";
    return new Promise<string>((resolve) => {
      process.stdin.setEncoding("utf-8");
      process.stdin.on("data", (chunk: string) => (data += chunk));
      process.stdin.on("end", () => resolve(data));
    });
  }))();
  const token = (raw || "").trim();
  if (!token) {
    ctx.stderr("no token provided\n");
    return ExitCode.USAGE;
  }
  if (!token.startsWith("dvct_")) {
    ctx.stderr("token must start with dvct_\n");
    return ExitCode.USAGE;
  }

  const fetchImpl = ctx.fetchImpl ?? fetch;
  // No time limit unless --timeout is given.
  const timeoutMs = ctx.globalFlags.timeout;
  const ctrl = new AbortController();
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(`${opts.serverUrl}/v1/auth/whoami`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
  } catch (e) {
    if (ctrl.signal.aborted) {
      throw new CliError(
        ExitCode.UPSTREAM,
        `Request timed out after ${timeoutMs}ms: /v1/auth/whoami`
      );
    }
    // Network/DNS failure — upstream unreachable, not an auth failure.
    throw new CliError(ExitCode.UPSTREAM, `whoami request failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401) {
    throw new CliError(ExitCode.OAUTH_FAILED, "token rejected (invalid or expired)");
  }
  if (!res.ok) {
    // Other non-2xx (5xx, 404, …) — the server misbehaved, map to UPSTREAM.
    throw new CliError(ExitCode.UPSTREAM, `whoami failed: HTTP ${res.status}`);
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new CliError(ExitCode.UPSTREAM, "whoami response not JSON");
  }

  const b = (body && typeof body === "object") ? (body as Record<string, unknown>) : {};
  const userId = typeof b.userId === "string" ? b.userId : undefined;
  const tokenId = typeof b.tokenId === "string" ? b.tokenId : undefined;
  const scopesRaw = b.scopes;
  const scopes = Array.isArray(scopesRaw) ? (scopesRaw as string[]) : [];
  const expiresAt = typeof b.expiresAt === "number" ? b.expiresAt : 0;
  if (typeof userId !== "string" || typeof tokenId !== "string" || !userId || !tokenId) {
    throw new CliError(ExitCode.UPSTREAM, "whoami response missing userId/tokenId");
  }

  const newConfig: CliConfig = {
    serverUrl: opts.serverUrl,
    tokens: [
      {
        tokenId,
        token,
        userId,
        scopes,
        expiresAt,
      },
    ],
  };
  await writeConfig(newConfig, ctx.configPath ?? defaultConfigPath(ctx.env));

  ctx.stdout(`Logged in. tokenId=${tokenId} scopes=[${scopes.join(", ")}] expiresAt=${new Date(expiresAt).toISOString()}\n`);
  return ExitCode.OK;
}
