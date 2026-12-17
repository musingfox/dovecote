import { bindings, defineConfig } from "cf/config";

// The OIDC audience must equal the CLOUDFLARE_OIDC_EXPECTED_AUD of the
// dovecote deployment it calls, which is that deployment's URL.
const dovecoteUrl = {
	staging: "https://dovecote-staging.nick12703990.workers.dev",
	production: "https://dovecote.musingfox.me",
};

export default defineConfig((ctx) => {
	const mode = ctx.mode ?? "production";
	if (mode !== "staging" && mode !== "production") {
		throw new Error(`Unknown mode "${mode}": use staging or production`);
	}
	const url = dovecoteUrl[mode];
	return {
		worker: {
			name: mode === "staging" ? "dovecote-ntfy-staging" : "dovecote-ntfy",
			compatibilityDate: "2026-12-17",
			// Without it a fetch to a workers.dev URL on the same account skips
			// the public route and gets 404, which broke the staging exchange.
			compatibilityFlags: ["global_fetch_strictly_public"],
			entrypoint: "src/index.ts",
			// Callers reach it only through a Service binding.
			workersDev: false,
			previewUrls: false,
			observability: { enabled: true },
			env: {
				DOVECOTE_URL: bindings.text(url),
				DOVECOTE_OIDC: bindings.oidcToken({ audience: url }),
			},
		},
	};
});
