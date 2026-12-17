/**
 * cf-KV adapter (plan M7 / WizardLocalTokenMint).
 *
 * Implements the KV `put` surface used by `issueToken` (src/auth/api-token.ts)
 * on top of `cf kv keys put`, so the setup wizard can mint the first dvct_*
 * token locally while the HMAC computation and the three-key KV layout stay
 * single-sourced in production code.
 *
 * The namespace is addressed by id, resolved from cloudflare.config.ts for the
 * mode, so every call hits the deployed namespace and never a local simulation.
 * Values travel on stdin (`--file /dev/stdin`), never in argv, because any local
 * process can read argv and the values are credentials.
 */

export interface CfRunResult {
  code: number;
  stdout?: string;
  stderr?: string;
}

/** Runner executes a cf argv (without the leading `cf`), feeding `input` to its stdin. */
export type CfRunner = (
  args: string[],
  input?: string,
) => CfRunResult | Promise<CfRunResult>;

export interface CfKv {
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
  /** Read one key back; `null` when the key does not exist. */
  get(key: string): Promise<string | null>;
}

export interface WorkerTarget {
  name: string;
  kvNamespaceId: string;
}

/** The Worker name and OAUTH_KV namespace id cloudflare.config.ts declares for `mode`. */
export async function resolveWorkerTarget(mode: string): Promise<WorkerTarget> {
  const config = (await import("../../cloudflare.config.js")).default;
  const { worker } = await config({ mode, isPreview: false });
  const kv = worker.env?.OAUTH_KV;
  if (kv?.type !== "kv" || kv.id === undefined) {
    throw new Error(`cloudflare.config.ts declares no OAUTH_KV namespace id for mode ${mode}`);
  }
  return { name: worker.name, kvNamespaceId: kv.id };
}

/**
 * `cf kv keys get` on a missing key fails with the Cloudflare API error
 * `[10009]` and a `404 Not Found` on a non-zero exit. Anything else non-zero —
 * auth, network, wrong namespace — is a real failure and must throw (A2).
 */
export function isKvKeyNotFound(res: CfRunResult): boolean {
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  return /\[10009\]/.test(text) && /404 Not Found/i.test(text);
}

/**
 * Build a KV-namespace-shaped adapter targeting the OAUTH_KV namespace of `mode`.
 * A non-zero runner exit throws, which `issueToken` wraps into KVWriteError.
 *
 * @param mode    cloudflare.config.ts mode ("staging" | "production")
 * @param runner  executes the cf argv; injectable for tests
 * @param onWrite optional progress hook, called with the key before each write
 */
export function makeCfKv(
  mode: string,
  runner: CfRunner,
  onWrite?: (key: string) => void,
): CfKv {
  return {
    async put(key, value, options) {
      onWrite?.(key);
      const { kvNamespaceId } = await resolveWorkerTarget(mode);
      const args = ["kv", "keys", "put", key, "--namespace-id", kvNamespaceId, "--file", "/dev/stdin"];
      if (options?.expirationTtl !== undefined) {
        args.push("--expiration-ttl", String(options.expirationTtl));
      }
      const res = await runner(args, value);
      if (res.code !== 0) {
        throw new Error(
          `cf kv keys put failed for ${key} (exit ${res.code})${res.stderr ? `: ${res.stderr.trim()}` : ""}`,
        );
      }
    },

    async get(key) {
      const { kvNamespaceId } = await resolveWorkerTarget(mode);
      const res = await runner(["kv", "keys", "get", key, "--namespace-id", kvNamespaceId, "--text"]);
      if (res.code !== 0) {
        if (isKvKeyNotFound(res)) {
          return null;
        }
        throw new Error(
          `cf kv keys get failed for ${key} (exit ${res.code})${res.stderr ? `: ${res.stderr.trim()}` : ""}`,
        );
      }
      return res.stdout ?? "";
    },
  };
}
