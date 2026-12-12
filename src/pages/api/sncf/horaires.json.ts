import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
	buildSncfAuthHeaders,
	createStopBlockMatcher,
	fetchSncfNavitia,
	mergeSncfSchedules,
	navitiaItemsToSchedules,
	parseStopCodeUics,
	streamSiriJourneys,
	type SncfSchedule
} from '../../../lib/sncf';

export const prerender = false;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const NAVITIA_COUNT = 25;
const FORBIDDEN_MODES =
	'forbidden_uris[]=physical_mode:Metro&forbidden_uris[]=physical_mode:Bus&forbidden_uris[]=physical_mode:Tramway&forbidden_uris[]=physical_mode:RapidTransit&forbidden_uris[]=physical_mode:Coach';

function jsonResponse(body: unknown, status = 200, cacheControl = 'no-cache'): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl }
	});
}

/**
 * Horaires temps réel SNCF d'une gare, fusion de :
 * - Navitia SNCF (departures/arrivals, data_freshness=realtime) : couverture large, identifiants de trajet
 * - SIRI Lite (flux XML lu en streaming) : quais, train à quai, retards à jour, suppressions d'arrêts
 */
export const GET: APIRoute = async ({ request }) => {
	try {
		const url = new URL(request.url);
		const stopName = url.searchParams.get('stopName');
		const monitoringRef = url.searchParams.get('monitoringRef');
		const stopAreaParam = url.searchParams.get('stopAreaId');
		const stopCodeUics = parseStopCodeUics(url.searchParams.get('stopCodeUic') || monitoringRef);
		const limit = Math.min(
			Math.max(Number.parseInt(url.searchParams.get('limit') || String(DEFAULT_LIMIT), 10) || DEFAULT_LIMIT, 1),
			MAX_LIMIT
		);

		const primaryUic = stopCodeUics[0] ?? null;
		const resolvedStopAreaId =
			stopAreaParam ||
			(monitoringRef?.startsWith('stop_area:') ? monitoringRef : null) ||
			(primaryUic ? `stop_area:SNCF:${primaryUic}` : null);

		if (!resolvedStopAreaId && stopCodeUics.length === 0 && !stopName) {
			return jsonResponse({ error: 'stopAreaId, stopCodeUic ou stopName requis' }, 400);
		}

		const headers = buildSncfAuthHeaders(env.SNCF_API_USERNAME, env.SNCF_API_PASSWORD);

		const navitiaRequest = async (kind: 'departures' | 'arrivals'): Promise<SncfSchedule[] | null> => {
			if (!headers || !resolvedStopAreaId) return null;
			const data = await fetchSncfNavitia(
				`/stop_areas/${encodeURIComponent(resolvedStopAreaId)}/${kind}?data_freshness=realtime&count=${NAVITIA_COUNT}&${FORBIDDEN_MODES}`,
				headers,
				{ timeoutMs: 7000 }
			);
			return navitiaItemsToSchedules(data, kind === 'departures' ? 'departure' : 'arrival', primaryUic);
		};

		const [navDepartures, navArrivals, siriJourneys] = await Promise.allSettled([
			navitiaRequest('departures'),
			navitiaRequest('arrivals'),
			streamSiriJourneys(createStopBlockMatcher(stopCodeUics, stopName), { timeoutMs: 6000, cacheTtl: 45 })
		]);

		const navitiaSchedules: SncfSchedule[] = [];
		let navitiaAvailable = false;
		for (const result of [navDepartures, navArrivals]) {
			if (result.status === 'fulfilled' && result.value) {
				navitiaAvailable = true;
				navitiaSchedules.push(...result.value);
			}
		}

		const effectiveUics = Array.from(
			new Set([
				...stopCodeUics,
				...navitiaSchedules.map((s) => s.stopCodeUic).filter((u): u is string => Boolean(u))
			])
		);

		const siriData = siriJourneys.status === 'fulfilled' ? siriJourneys.value : [];
		const schedules = mergeSncfSchedules(navitiaSchedules, siriData, effectiveUics, stopName, limit);

		const source = navitiaAvailable
			? siriData.length > 0
				? 'sncf-hybrid'
				: 'sncf-navitia'
			: 'sncf-siri-lite';

		const warnings: string[] = [];
		if (!headers) warnings.push('SNCF_API_USERNAME manquant : horaires Navitia indisponibles');
		else if (!navitiaAvailable && resolvedStopAreaId) warnings.push('API SNCF Navitia indisponible');

		return jsonResponse(
			{
				source,
				realtime: schedules.some((s) => s.isRealtime),
				updatedAt: new Date().toISOString(),
				stopAreaId: resolvedStopAreaId,
				stopCodeUic: effectiveUics[0] ?? null,
				stopName,
				schedules,
				...(warnings.length > 0 ? { warning: warnings.join(' ; ') } : {})
			},
			200,
			'public, s-maxage=25, stale-while-revalidate=30'
		);
	} catch {
		return jsonResponse({ error: 'Erreur serveur' }, 500);
	}
};
