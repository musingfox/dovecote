import { bindings, defineConfig } from "cf/config";

const base = {
	compatibilityDate: "2024-01-01",
	// workers-oauth-provider resolves client metadata documents only with
	// global_fetch_strictly_public set, so the fetch cannot reach a private origin,
	// and it fetches them with `cache: "no-store"`, which throws without
	// cache_option_enabled before compatibility_date 2024-11-11.
	compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public", "cache_option_enabled"],
	entrypoint: "src/index.ts",
	previewUrls: false,
	// Workers Logs makes the audit console lines queryable.
	observability: { enabled: true },
};

// The setup wizard and scripts pass these mode names with --mode. Without
// --mode, ctx.mode is undefined and production is used, as Wrangler's top level
// was. Any other mode throws so a typo cannot deploy to production.
export default defineConfig((ctx) => {
	switch (ctx.mode) {
		case "staging":
			return {
				worker: {
					...base,
					name: "dovecote-staging",
					// Staging has no custom domain.
					workersDev: true,
					env: {
						OAUTH_KV: bindings.kv({ id: "869f4dd5df204c97842095366bf169e1" }),
					},
				},
			};
		case "production":
		case undefined:
			return {
				worker: {
					...base,
					name: "dovecote",
					domains: ["dovecote.musingfox.me"],
					workersDev: false,
					env: {
						GITHUB_OIDC_EXPECTED_AUD: bindings.text("dovecote"),
						GITHUB_OIDC_ALLOWED_OWNER: bindings.text("musingfox"),
						OAUTH_KV: bindings.kv({ id: "371678f8ea88456eb1bf37b13fe265a7" }),
					},
				},
			};
		default:
			throw new Error(`Unknown mode "${ctx.mode}": use staging or production`);
	}
});
