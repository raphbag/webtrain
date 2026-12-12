import type { APIRoute } from 'astro';

export const prerender = false;

export const GET: APIRoute = async () => {
	try {
		// Tracés du réseau ferré national (open data SNCF, sans clé API)
		const init: RequestInit & { cf?: { cacheEverything?: boolean; cacheTtl?: number } } = {
			signal: AbortSignal.timeout(10000),
			cf: { cacheEverything: true, cacheTtl: 86400 }
		};
		const response = await fetch(
			'https://ressources.data.sncf.com/api/explore/v2.1/catalog/datasets/formes-des-lignes-du-rfn/exports/geojson?limit=-1',
			init
		);

		if (!response.ok) {
			return new Response(JSON.stringify({ error: `SNCF Open Data API responded with ${response.status}` }), {
				status: response.status,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		const data = (await response.json()) as any;

		const normalizedLignes =
			data.features?.map((feature: any) => ({
				type: 'Feature',
				geometry: feature.geometry,
				properties: {
					id: feature.properties.code_ligne,
					name: 'Grandes lignes',
					code: feature.properties.code_ligne,
					color: '1D4ED8', // Couleur par défaut SNCF
					type: 'sncf',
					data_source: 'sncf',
					mode: 'Grandes lignes'
				}
			})) || [];

		return new Response(JSON.stringify({ type: 'FeatureCollection', features: normalizedLignes }), {
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'public, max-age=86400'
			}
		});
	} catch (error) {
		return new Response(JSON.stringify({ error: (error as Error).message }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' }
		});
	}
};
