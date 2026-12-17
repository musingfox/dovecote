import { expect, test } from "bun:test";
import { createNotifier } from "../src/notify";

const BASE = "https://dovecote.test";
const ID_TOKEN = "header.payload.signature";
const TOKEN = "dvct_secret";

interface Call {
  url: string;
  init: RequestInit;
}

function harness(opts: { exchange?: () => Response; notify?: () => Response } = {}) {
  let now = 1_000_000;
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === `${BASE}/v1/auth/cloudflare-oidc`) {
      return opts.exchange?.() ?? Response.json({ token: TOKEN, expiresAt: now + 900_000 }, { status: 201 });
    }
    return opts.notify?.() ?? Response.json({ ok: true, messageId: 7 });
  };
  const notify = createNotifier({ baseUrl: BASE, getIdToken: async () => ID_TOKEN, fetch, now: () => now });
  return {
    notify,
    calls,
    exchanges: () => calls.filter((c) => c.url.endsWith("/v1/auth/cloudflare-oidc")).length,
    advance: (ms: number) => (now += ms),
  };
}

test("exchanges the Worker's id token, then notifies with the dovecote token", async () => {
  const h = harness();
  expect(await h.notify({ channel: "telegram-default", text: "hi" })).toEqual({ ok: true, messageId: 7 });
  expect(h.calls).toHaveLength(2);
  expect(JSON.parse(h.calls[0]!.init.body as string)).toEqual({ id_token: ID_TOKEN });
  expect(h.calls[1]!.url).toBe(`${BASE}/v1/notify`);
  expect((h.calls[1]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  expect(JSON.parse(h.calls[1]!.init.body as string)).toEqual({ channel: "telegram-default", content: { text: "hi" } });
});

test("reuses the token while a minute or more is left, and exchanges again after", async () => {
  const h = harness();
  await h.notify({ channel: "c", text: "1" });
  h.advance(840_000);
  await h.notify({ channel: "c", text: "2" });
  expect(h.exchanges()).toBe(1);
  h.advance(1);
  await h.notify({ channel: "c", text: "3" });
  expect(h.exchanges()).toBe(2);
});

test("concurrent first calls share one exchange", async () => {
  const h = harness();
  await Promise.all([1, 2, 3, 4, 5, 6].map((i) => h.notify({ channel: "c", text: String(i) })));
  expect(h.exchanges()).toBe(1);
});

test("a refused exchange throws without notifying, and the next call tries again", async () => {
  let status = 403;
  const h = harness({ exchange: () => Response.json({ error: "forbidden" }, { status }) });
  await expect(h.notify({ channel: "c", text: "x" })).rejects.toThrow("dovecote token exchange failed: 403 forbidden");
  expect(h.calls).toHaveLength(1);
  status = 429;
  await expect(h.notify({ channel: "c", text: "x" })).rejects.toThrow("dovecote token exchange failed: 429");
  expect(h.exchanges()).toBe(2);
});

test("a 401 from notify drops the cached token", async () => {
  let status = 401;
  const h = harness({ notify: () => Response.json({ error: "unauthorized" }, { status }) });
  await expect(h.notify({ channel: "c", text: "x" })).rejects.toThrow("dovecote notify failed: 401 unauthorized");
  status = 200;
  await h.notify({ channel: "c", text: "x" });
  expect(h.exchanges()).toBe(2);
});

test("other notify errors keep the token and name dovecote's error code", async () => {
  let status = 400;
  const h = harness({ notify: () => Response.json({ error: "invalid_request" }, { status }) });
  await expect(h.notify({ channel: "c", text: "x" })).rejects.toThrow("dovecote notify failed: 400 invalid_request");
  status = 200;
  await h.notify({ channel: "c", text: "x" });
  expect(h.exchanges()).toBe(1);
});

test("errors never carry the id token or the dovecote token", async () => {
  const h = harness({ notify: () => new Response("not json", { status: 500 }) });
  const err = await h.notify({ channel: "c", text: "x" }).catch((e: Error) => e);
  expect(String(err)).toBe("Error: dovecote notify failed: 500");
  expect(String(err)).not.toContain(TOKEN);
  expect(String(err)).not.toContain(ID_TOKEN);
});
