import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
	SncfApiError,
	buildSncfAuthHeaders,
	extractUicCode,
	fetchSncfNavitia,
	normalizeSncfDisruptions,
	normalizeText
} from '../../../lib/sncf';

export const prerender = false;

const MAX_DISRUPTIONS = 15;
const LINES_PAGE_SIZE = 200;
const LINES_CACHE_TTL_S = 6 * 60 * 60;

interface SncfLineSummary {
	id: string;
	code: string;
	name: string;
}

function jsonResponse(body: unknown, cacheControl = 'no-cache'): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl }
	});
}

function emptyPayload(
	lineCode: string | null,
	lineName: string | null,
	stopCodeUic: string | null,
	stopAreaId: string | null,
	warning?: string
) {
	return {
		lineCode,
		lineName,
		stopCodeUic,
		stopAreaId,
		disruptions: [],
		traffic_reports: [],
		...(warning ? { warning } : {})
	};
}

function sortDisruptions(disruptions: any[]): any[] {
	return disruptions
		.sort((a, b) => {
			const pa = typeof a.severity?.priority === 'number' ? a.severity.priority : 99;
			const pb = typeof b.severity?.priority === 'number' ? b.severity.priority : 99;
			if (pa !== pb) return pa - pb;
			return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
		})
		.slice(0, MAX_DISRUPTIONS);
}

async function fetchAllSncfLines(headers: Record<string, string>): Promise<SncfLineSummary[]> {
	const path = (page: number) => `/lines?count=${LINES_PAGE_SIZE}&start_page=${page}`;
	const first = await fetchSncfNavitia<{ pagination?: { total_result?: number }; lines?: any[] }>(path(0), headers, {
		cacheTtl: LINES_CACHE_TTL_S
	});
	const total = Number.parseInt(String(first?.pagination?.total_result || 0), 10) || 0;
	const pages = Math.max(1, Math.ceil(total / LINES_PAGE_SIZE));
	const all: any[] = Array.isArray(first?.lines) ? [...first.lines] : [];

	const rest = await Promise.allSettled(
		Array.from({ length: pages - 1 }, (_, i) =>
			fetchSncfNavitia<{ lines?: any[] }>(path(i + 1), headers, { cacheTtl: LINES_CACHE_TTL_S })
		)
	);
	for (const result of rest) {
		if (result.status === 'fulfilled' && Array.isArray(result.value?.lines)) all.push(...result.value.lines);
	}

	return all
		.filter((line) => line?.id && line?.code)
		.map((line) => ({ id: String(line.id), code: String(line.code), name: String(line.name || line.code) }));
}

function resolveLineId(lines: SncfLineSummary[], lineCode: string | null, lineName: string | null): string | null {
	if (lineCode) {
		const code = normalizeText(lineCode);
		const byCode = lines.find((line) => normalizeText(line.code) === code);
		if (byCode) return byCode.id;
	}
	if (lineName) {
		const name = normalizeText(lineName);
		const exact = lines.find((line) => normalizeText(line.name) === name);
		if (exact) return exact.id;
		const partial = lines.find((line) => normalizeText(line.name).includes(name));
		if (partial) return partial.id;
	}
	return null;
}

export const GET: APIRoute = async ({ request }) => {
	const url = new URL(request.url);
	const lineCode = url.searchParams.get('lineCode') || url.searchParams.get('lineRef');
	const lineName = url.searchParams.get('lineName');
	const stopAreaParam = url.searchParams.get('stopAreaId');
	const stopCodeUic = extractUicCode(url.searchParams.get('stopCodeUic'));
	const resolvedStopAreaId =
		stopAreaParam || (stopCodeUic ? `stop_area:SNCF:${stopCodeUic}` : null);

	try {
		if (!resolvedStopAreaId && !lineCode && !lineName) {
			return new Response(JSON.stringify({ error: 'stopAreaId, stopCodeUic, lineCode ou lineName requis' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		const headers = buildSncfAuthHeaders(env.SNCF_API_USERNAME, env.SNCF_API_PASSWORD);
		if (!headers) {
			return jsonResponse(
				emptyPayload(
					lineCode,
					lineName,
					stopCodeUic,
					resolvedStopAreaId,
					'SNCF_API_USERNAME manquant: perturbations SNCF indisponibles'
				)
			);
		}

		// Cas principal : traffic_reports de la gare (sur SNCF Navitia /disruptions sur stop_area renvoie 404).
		if (resolvedStopAreaId) {
			const data = await fetchSncfNavitia<{ disruptions?: any[] }>(
				`/stop_areas/${encodeURIComponent(resolvedStopAreaId)}/traffic_reports?count=50`,
				headers,
				{ timeoutMs: 7000 }
			);
			const disruptions = sortDisruptions(normalizeSncfDisruptions(data?.disruptions ?? []));
			return jsonResponse(
				{
					...emptyPayload(lineCode, lineName, stopCodeUic, resolvedStopAreaId),
					disruptions
				},
				'public, s-maxage=60, stale-while-revalidate=120'
			);
		}

		// Les tracés « Grandes lignes » utilisent des codes RFN sans correspondance Navitia.
		const isRfnCode = Boolean(lineCode && /^\d{6}$/.test(lineCode));
		if (isRfnCode || normalizeText(lineName || '') === 'grandes lignes') {
			return jsonResponse(emptyPayload(lineCode, lineName, null, null));
		}

		const lines = await fetchAllSncfLines(headers);
		const lineId = resolveLineId(lines, lineCode, lineName);
		if (!lineId) return jsonResponse(emptyPayload(lineCode, lineName, null, null));

		const data = await fetchSncfNavitia<{ disruptions?: any[] }>(
			`/lines/${encodeURIComponent(lineId)}/traffic_reports?count=100`,
			headers,
			{ timeoutMs: 7000 }
		);
		return jsonResponse(
			{
				...emptyPayload(lineCode, lineName, null, null),
				disruptions: sortDisruptions(normalizeSncfDisruptions(data?.disruptions ?? []))
			},
			'public, s-maxage=60, stale-while-revalidate=120'
		);
	} catch (error) {
		const warning =
			error instanceof SncfApiError ? `Erreur SNCF: ${error.status}` : 'Erreur serveur SNCF';
		return jsonResponse(emptyPayload(lineCode, lineName, stopCodeUic, resolvedStopAreaId, warning));
	}
};
