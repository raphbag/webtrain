import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { SncfApiError, buildSncfAuthHeaders, extractStopPointUic, fetchSncfNavitia } from '../../../lib/sncf';

export const prerender = false;

const ITEMS_PER_PAGE = 1000;
const CACHE_TTL_S = 86400;
const FILTER = encodeURIComponent(
	'physical_mode.id=physical_mode:Train or physical_mode.id=physical_mode:LongDistanceTrain or physical_mode.id=physical_mode:LocalTrain'
);

interface StopAreasPage {
	pagination?: { total_result?: number };
	stop_areas?: any[];
}

function jsonError(status: number, error: string): Response {
	return new Response(JSON.stringify({ error }), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

export const GET: APIRoute = async () => {
	try {
		const headers = buildSncfAuthHeaders(env.SNCF_API_USERNAME, env.SNCF_API_PASSWORD);
		if (!headers) {
			return jsonError(500, 'SNCF_API_USERNAME is not configured');
		}

		const pagePath = (page: number) =>
			`/stop_areas?filter=${FILTER}&count=${ITEMS_PER_PAGE}&start_page=${page}`;

		const first = await fetchSncfNavitia<StopAreasPage>(pagePath(0), headers, {
			cacheTtl: CACHE_TTL_S,
			timeoutMs: 15000
		});
		const total = Number.parseInt(String(first?.pagination?.total_result || 0), 10) || 0;
		const pages = Math.max(1, Math.ceil(total / ITEMS_PER_PAGE));

		const stopAreas: any[] = Array.isArray(first?.stop_areas) ? [...first.stop_areas] : [];
		const rest = await Promise.allSettled(
			Array.from({ length: pages - 1 }, (_, i) =>
				fetchSncfNavitia<StopAreasPage>(pagePath(i + 1), headers, { cacheTtl: CACHE_TTL_S, timeoutMs: 15000 })
			)
		);
		for (const result of rest) {
			if (result.status === 'fulfilled' && Array.isArray(result.value?.stop_areas)) {
				stopAreas.push(...result.value.stop_areas);
			}
		}

		const seen = new Set<string>();
		const features: any[] = [];
		for (const area of stopAreas) {
			if (!area?.id || seen.has(area.id)) continue;
			seen.add(area.id);

			const lon = Number.parseFloat(area.coord?.lon ?? '0');
			const lat = Number.parseFloat(area.coord?.lat ?? '0');
			if (!Number.isFinite(lon) || !Number.isFinite(lat) || (lon === 0 && lat === 0)) continue;

			const codeUic = extractStopPointUic(area);

			features.push({
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [lon, lat] },
				properties: {
					id: area.id,
					stop_area_id: area.id,
					name: area.name,
					code_uic: codeUic,
					exploitant: 'SNCF',
					data_source: 'sncf',
					type: 'sncf'
				}
			});
		}

		return new Response(JSON.stringify({ type: 'FeatureCollection', features }), {
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'public, max-age=86400'
			}
		});
	} catch (error) {
		if (error instanceof SncfApiError) {
			return jsonError(error.status, `SNCF API responded with ${error.status}`);
		}
		return jsonError(500, (error as Error).message);
	}
};
