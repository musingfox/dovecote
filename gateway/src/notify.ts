export interface NotifyInput {
  channel: string;
  text: string;
}

export interface NotifierDeps {
  baseUrl: string;
  getIdToken: () => Promise<string>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  exchangeTimeoutMs?: number;
}

// dovecote lets each Worker exchange 5 times a minute, so a token is reused
// until it has less than this left.
const REFRESH_MARGIN_MS = 60_000;

// A waiter gives up on a token exchange after this long.
const EXCHANGE_TIMEOUT_MS = 5_000;

interface CachedToken {
  token: string;
  expiresAt: number;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

function failure(step: string, status: number, body: Record<string, unknown>): Error {
  const code = typeof body.error === "string" ? ` ${body.error}` : "";
  return new Error(`dovecote ${step} failed: ${status}${code}`);
}

export function createNotifier(deps: NotifierDeps): (input: NotifyInput) => Promise<unknown> {
  let cached: CachedToken | undefined;
  let pending: Promise<CachedToken> | undefined;

  async function exchange(): Promise<CachedToken> {
    const res = await deps.fetch(`${deps.baseUrl}/v1/auth/cloudflare-oidc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id_token: await deps.getIdToken() }),
    });
    const body = await readJson(res);
    if (res.status !== 201) throw failure("token exchange", res.status, body);
    return { token: body.token as string, expiresAt: body.expiresAt as number };
  }

  async function token(): Promise<string> {
    if (cached && cached.expiresAt - deps.now() >= REFRESH_MARGIN_MS) return cached.token;
    // Concurrent calls share one exchange instead of each spending the limit.
    // A waiter that times out does not exchange again (same limit); it only
    // clears this pending so the next request starts a fresh exchange.
    const mine: Promise<CachedToken> = (pending ??= exchange()
      .then((fresh) => {
        // A late finish must not replace a newer pending's result.
        if (pending === mine) cached = fresh;
        return fresh;
      })
      .finally(() => {
        if (pending === mine) pending = undefined;
      }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (pending === mine) pending = undefined;
        reject(new Error("dovecote token exchange timed out"));
      }, deps.exchangeTimeoutMs ?? EXCHANGE_TIMEOUT_MS);
    });
    try {
      return (await Promise.race([mine, timedOut])).token;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (input) => {
    const used = await token();
    const res = await deps.fetch(`${deps.baseUrl}/v1/notify`, {
      method: "POST",
      headers: { authorization: `Bearer ${used}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: input.channel, content: { text: input.text } }),
    });
    const body = await readJson(res);
    if (res.status === 401 && cached?.token === used) cached = undefined;
    if (!res.ok) throw failure("notify", res.status, body);
    return body;
  };
}
