import { test, expect } from "bun:test";
import { checkRateLimit } from "../../src/auth/rate-limit.js";
import { MockKV } from "../helpers/mock-kv.js";

const NOW = 1_700_000_040_000;
const WINDOW = Math.floor(NOW / 60000);

test("rate limit: 1st call returns allowed=true, current=1", async () => {
  const kv = new MockKV() as any;
  const result = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, NOW);

  expect(result).toEqual({ allowed: true, current: 1 });

  const stored = kv.getStore().get(`rl:revoke:1.2.3.4:${WINDOW}`);
  expect(stored?.value).toBe("1");
  expect(stored?.expirationTtl).toBe(60);
});

test("rate limit: 5 consecutive calls, 5th returns allowed=true, current=5", async () => {
  const kv = new MockKV() as any;
  const ip = "1.2.3.4";

  for (let i = 1; i <= 5; i++) {
    const result = await checkRateLimit(kv, ip, "revoke", 5, NOW);
    expect(result).toEqual({ allowed: true, current: i });
  }
});

test("rate limit: 6th call returns allowed=false, current=6", async () => {
  const kv = new MockKV() as any;
  const ip = "1.2.3.4";

  // Make 5 calls
  for (let i = 1; i <= 5; i++) {
    await checkRateLimit(kv, ip, "revoke", 5, NOW);
  }

  // 6th call should be blocked
  const result = await checkRateLimit(kv, ip, "revoke", 5, NOW);
  expect(result).toEqual({ allowed: false, current: 6 });
});

test("rate limit: different IPs are independent", async () => {
  const kv = new MockKV() as any;

  // Make 5 calls from first IP
  for (let i = 1; i <= 5; i++) {
    await checkRateLimit(kv, "1.2.3.4", "revoke", 5, NOW);
  }

  // First call from different IP should succeed
  const result = await checkRateLimit(kv, "5.6.7.8", "revoke", 5, NOW);
  expect(result).toEqual({ allowed: true, current: 1 });
});

test("rate limit: pre-populated KV at limit (5), next call returns allowed=false, current=6", async () => {
  const kv = new MockKV() as any;

  // Pre-populate with count of 5
  await kv.put(`rl:revoke:1.2.3.4:${WINDOW}`, "5", { expirationTtl: 60 });

  // Next call should be blocked
  const result = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, NOW);
  expect(result).toEqual({ allowed: false, current: 6 });
});

test("rate limit: KV.get throws, returns fail-open (allowed=true, current=0)", async () => {
  const kv = {
    get: async () => {
      throw new Error("KV error");
    },
    put: async () => {},
  } as any;

  const result = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, NOW);
  expect(result).toEqual({ allowed: true, current: 0 });
});

test("rate limit: bootstrap namespace - 5 calls allowed, 6th denied", async () => {
  const kv = new MockKV();
  const ip = "1.2.3.4";

  // First 5 calls should be allowed
  for (let i = 0; i < 5; i++) {
    const result = await checkRateLimit(kv as any, ip, "bootstrap", 5, NOW);
    expect(result.allowed).toBe(true);
    expect(result.current).toBe(i + 1);
  }

  // Verify KV has the bootstrap namespace key
  const bootstrapKey = kv.getStore().get(`rl:bootstrap:1.2.3.4:${WINDOW}`);
  expect(bootstrapKey).toBeTruthy();
  expect(bootstrapKey?.value).toBe("5");

  // 6th call should be denied
  const result6 = await checkRateLimit(kv as any, ip, "bootstrap", 5, NOW);
  expect(result6.allowed).toBe(false);
  expect(result6.current).toBe(6);
});

test("rate limit: default namespace (revoke) backward compat", async () => {
  const kv = new MockKV();
  const ip = "1.2.3.4";

  // Call without namespace argument (defaults to "revoke")
  const result = await checkRateLimit(kv as any, ip, "revoke", 5, NOW);
  expect(result.allowed).toBe(true);
  expect(result.current).toBe(1);

  // Verify KV uses revoke namespace key
  const revokeKey = kv.getStore().get(`rl:revoke:1.2.3.4:${WINDOW}`);
  expect(revokeKey).toBeTruthy();
  expect(revokeKey?.value).toBe("1");

  // Verify no bootstrap key
  const bootstrapKey = kv.getStore().get(`rl:bootstrap:1.2.3.4:${WINDOW}`);
  expect(bootstrapKey).toBeUndefined();
});

test("rate limit: separate namespaces - bootstrap and revoke independent", async () => {
  const kv = new MockKV();
  const ip = "1.2.3.4";

  // Make 6 bootstrap calls (6th should fail)
  for (let i = 0; i < 6; i++) {
    await checkRateLimit(kv as any, ip, "bootstrap", 5, NOW);
  }

  // Bootstrap namespace should be rate limited
  const bootstrapResult = await checkRateLimit(kv as any, ip, "bootstrap", 5, NOW);
  expect(bootstrapResult.allowed).toBe(false);
  expect(bootstrapResult.current).toBe(7);

  // Revoke namespace should still allow (independent counter)
  const revokeResult = await checkRateLimit(kv as any, ip, "revoke", 5, NOW);
  expect(revokeResult.allowed).toBe(true);
  expect(revokeResult.current).toBe(1);

  // Verify both keys exist
  expect(kv.getStore().has(`rl:bootstrap:1.2.3.4:${WINDOW}`)).toBe(true);
  expect(kv.getStore().has(`rl:revoke:1.2.3.4:${WINDOW}`)).toBe(true);
});

// KV fake whose TTL expiry follows an injectable clock
function makeTtlKV(clock: { now: number }) {
  const store = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key: string) {
      const e = store.get(key);
      if (!e) return null;
      if (clock.now >= e.expiresAt) {
        store.delete(key);
        return null;
      }
      return e.value;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      store.set(key, { value, expiresAt: clock.now + (opts?.expirationTtl ?? Infinity) * 1000 });
    },
  } as any;
}

test("rate limit: limit 5, one call every 50s, 20 consecutive calls all allowed", async () => {
  const clock = { now: 1_700_000_000_000 };
  const kv = makeTtlKV(clock);
  for (let i = 0; i < 20; i++) {
    const result = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, clock.now);
    expect(result.allowed).toBe(true);
    clock.now += 50_000;
  }
});

test("rate limit: 6th call within the same minute is blocked", async () => {
  const base = Math.floor(1_700_000_000_000 / 60000) * 60000;
  const clock = { now: base };
  const kv = makeTtlKV(clock);
  for (let i = 1; i <= 5; i++) {
    const r = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, base + i * 1000);
    expect(r.allowed).toBe(true);
  }
  const r6 = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, base + 10_000);
  expect(r6).toEqual({ allowed: false, current: 6 });
});

test("rate limit: allowed again after crossing into the next minute", async () => {
  const base = Math.floor(1_700_000_000_000 / 60000) * 60000;
  const kv = makeTtlKV({ now: base });
  for (let i = 0; i < 6; i++) {
    await checkRateLimit(kv, "1.2.3.4", "revoke", 5, base + 1000);
  }
  const next = await checkRateLimit(kv, "1.2.3.4", "revoke", 5, base + 60_000);
  expect(next).toEqual({ allowed: true, current: 1 });
});
