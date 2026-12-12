import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "webtrain",
		compatibilityDate: "2026-06-23",
		compatibilityFlags: [
			"nodejs_compat",
			"global_fetch_strictly_public",
		],
		workersDev: true,
		previewUrls: true,
		env: {
			SESSION: bindings.kv(
				process.env.CLOUDFLARE_SESSION_KV_ID
					? { id: process.env.CLOUDFLARE_SESSION_KV_ID }
					: undefined
			),
			IDFM_API_KEY: bindings.secret(),
			SNCF_API_USERNAME: bindings.secret(),
			SNCF_API_PASSWORD: bindings.text(""),
			PUBLIC_GOOGLE_MAPS_API_KEY: bindings.secret(),
		},
		observability: {
			enabled: false,
			headSamplingRate: 1,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				persist: true,
				invocationLogs: true,
			},
			traces: {
				enabled: false,
				persist: true,
				headSamplingRate: 1,
			},
		},
	},
});
