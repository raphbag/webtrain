/**
 * Utilitaires serveur SNCF (Navitia + SIRI Lite) partagés par les endpoints /api/sncf/*.
 *
 * Ce module ne doit PAS importer `cloudflare:workers` : il est testé directement sous Node
 * (tests/sncf.test.ts). Les secrets sont donc passés en paramètres par les endpoints.
 * Il n'utilise que de la syntaxe TypeScript « effaçable » (pas d'enum ni de paramètre-propriété).
 */

export const SNCF_API_BASE_URL = 'https://api.sncf.com/v1/coverage/sncf';
export const SIRI_LITE_URL =
	'https://proxy.transport.data.gouv.fr/resource/sncf-siri-lite-estimated-timetable';
export const PARIS_TIME_ZONE = 'Europe/Paris';
export const RECENT_PAST_TOLERANCE_MS = 2 * 60 * 1000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SncfScheduleSource = 'sncf-navitia' | 'sncf-siri-lite' | 'sncf-hybrid';

export interface SncfSchedule {
	type: 'departure' | 'arrival';
	destination?: string;
	origin?: string;
	aimedTime: string;
	expectedTime?: string;
	platform: string;
	isCancelled: boolean;
	journeyNote: string | null;
	vehicleAtStop: boolean;
	vehicleJourneyRef?: string;
	trainNumber?: string | null;
	commercialMode?: string | null;
	isRealtime: boolean;
	delayMinutes?: number | null;
	disruptionReason?: string | null;
	hasDeletedStop?: boolean;
	hasAddedStop?: boolean;
	stopCodeUic?: string | null;
	dataSource: 'sncf';
	source: SncfScheduleSource;
}

export interface SiriParsedCall {
	callType: 'recorded' | 'estimated';
	stopPointRef: string;
	uic: string | null;
	stopPointName: string;
	aimedArrivalTime: string | null;
	expectedArrivalTime: string | null;
	aimedDepartureTime: string | null;
	expectedDepartureTime: string | null;
	arrivalPlatform: string | null;
	departurePlatform: string | null;
	arrivalStatus: string;
	departureStatus: string;
	isCancelled: boolean;
	isExtraCall: boolean;
	vehicleAtStop: boolean;
}

export interface SiriParsedJourney {
	datedVehicleJourneyRef: string | null;
	trainNumber: string | null;
	lineRef: string;
	publishedLineName: string;
	productCategory: string;
	commercialMode: string | null;
	originName: string;
	destinationName: string;
	isJourneyCancelled: boolean;
	calls: SiriParsedCall[];
}

export interface NavitiaImpactedStop {
	stop_point?: { id?: string; name?: string; codes?: Array<{ type?: string; value?: string }> };
	stop_time_effect?: string;
	arrival_status?: string;
	departure_status?: string;
	base_arrival_time?: string;
	base_departure_time?: string;
	amended_arrival_time?: string;
	amended_departure_time?: string;
	cause?: string;
}

export interface NavitiaDisruption {
	id?: string;
	disruption_id?: string;
	status?: string;
	cause?: string;
	severity?: { name?: string; effect?: string; color?: string; priority?: number };
	messages?: Array<{ text?: string; channel?: { types?: string[] } }>;
	impacted_objects?: Array<{
		pt_object?: { id?: string; name?: string; trip?: { id?: string; name?: string } };
		impacted_stops?: NavitiaImpactedStop[];
	}>;
	[key: string]: unknown;
}

export interface JourneyDisruptionAnalysis {
	isCancelled: boolean;
	hasDeletedStop: boolean;
	hasAddedStop: boolean;
	deletedStopIds: Set<string>;
	addedStops: NavitiaImpactedStop[];
	modifiedStops: NavitiaImpactedStop[];
	reason: string | null;
	severityEffect: string | null;
}

type CfRequestInit = RequestInit & {
	cf?: { cacheEverything?: boolean; cacheTtl?: number };
};

// ---------------------------------------------------------------------------
// Auth & fetch Navitia
// ---------------------------------------------------------------------------

export function buildSncfAuthHeaders(
	username?: string | null,
	password?: string | null
): Record<string, string> | null {
	if (!username) return null;
	return {
		Authorization: `Basic ${btoa(`${username}:${password ?? ''}`)}`,
		Accept: 'application/json'
	};
}

export class SncfApiError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/**
 * GET sur l'API SNCF Navitia. Lève SncfApiError si la réponse n'est pas OK.
 */
export async function fetchSncfNavitia<T = any>(
	path: string,
	headers: Record<string, string>,
	options: { cacheTtl?: number; timeoutMs?: number } = {}
): Promise<T> {
	const { cacheTtl = 0, timeoutMs = 8000 } = options;
	const init: CfRequestInit = {
		headers,
		signal: AbortSignal.timeout(timeoutMs)
	};
	if (cacheTtl > 0) {
		init.cf = { cacheEverything: true, cacheTtl };
	}
	const url = path.startsWith('http') ? path : `${SNCF_API_BASE_URL}${path}`;
	const response = await fetch(url, init);
	if (!response.ok) {
		throw new SncfApiError(response.status, `Erreur API SNCF (${response.status})`);
	}
	return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// Dates & heures Europe/Paris (indépendant du fuseau du Worker, qui est UTC)
// ---------------------------------------------------------------------------

const parisPartsFormatter = new Intl.DateTimeFormat('en-US', {
	timeZone: PARIS_TIME_ZONE,
	hourCycle: 'h23',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit'
});

const parisDateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
	timeZone: PARIS_TIME_ZONE,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
});

function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

function parisParts(utcMs: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
	const parts = parisPartsFormatter.formatToParts(new Date(utcMs));
	const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
	return { y: n('year'), mo: n('month'), d: n('day'), h: n('hour') % 24, mi: n('minute'), s: n('second') };
}

/** Décalage Europe/Paris (en minutes) à un instant UTC donné. */
function parisOffsetMinutes(utcMs: number): number {
	const p = parisParts(utcMs);
	const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
	return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}

/** `20261126T211500` (heure de Paris) → `2026-11-26T21:15:00+01:00`. */
export function navitiaDateTimeToIso(value: string | null | undefined): string | null {
	if (!value) return null;
	const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?$/.exec(value.trim());
	if (!m) return null;
	const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
	const s = Number(m[6] ?? 0);
	const wall = Date.UTC(y, mo - 1, d, h, mi, s);
	const firstOffset = parisOffsetMinutes(wall);
	let utc = wall - firstOffset * 60000;
	const offset = parisOffsetMinutes(utc);
	utc = wall - offset * 60000;
	const sign = offset >= 0 ? '+' : '-';
	const abs = Math.abs(offset);
	return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad2(s)}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** Timestamp (ms) → `YYYYMMDDTHHMMSS` en heure de Paris (format Navitia). */
export function formatNavitiaParisDateTime(utcMs: number): string {
	const p = parisParts(utcMs);
	return `${p.y}${pad2(p.mo)}${pad2(p.d)}T${pad2(p.h)}${pad2(p.mi)}${pad2(p.s)}`;
}

export function isoToParisHHMMSS(isoStr: string | null | undefined): string | null {
	if (!isoStr) return null;
	const ms = Date.parse(isoStr);
	if (Number.isNaN(ms)) return null;
	const p = parisParts(ms);
	return `${pad2(p.h)}${pad2(p.mi)}${pad2(p.s)}`;
}

/** Accepte `HHMMSS` ou `YYYYMMDDTHHMMSS` ; ignore `000000`. */
export function navitiaTimeToHHMMSS(value: string | null | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	let time: string | null = null;
	if (/^\d{6}$/.test(trimmed)) time = trimmed;
	else if (/^\d{8}T\d{6}$/.test(trimmed)) time = trimmed.slice(9, 15);
	if (!time || time === '000000') return null;
	return time;
}

export function calculateDelayMinutes(
	aimedIso: string | null | undefined,
	expectedIso: string | null | undefined
): number | null {
	if (!aimedIso || !expectedIso) return null;
	const aimed = Date.parse(aimedIso);
	const expected = Date.parse(expectedIso);
	if (!Number.isFinite(aimed) || !Number.isFinite(expected)) return null;
	return Math.round((expected - aimed) / 60000);
}

export function toParisDateKey(value: string | Date): string | null {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	return parisDateKeyFormatter.format(date);
}

function getScheduleTimestamp(schedule: Pick<SncfSchedule, 'aimedTime' | 'expectedTime'>): number | null {
	const ts = Date.parse(schedule.expectedTime || schedule.aimedTime);
	return Number.isNaN(ts) ? null : ts;
}

// ---------------------------------------------------------------------------
// Texte, UIC, matching de gares
// ---------------------------------------------------------------------------

export function decodeXmlEntities(value: string): string {
	return value
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#39;/g, "'");
}

/** Minuscules, sans accents, ponctuation → espaces. */
export function normalizeText(value: string): string {
	return value
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

/** Extrait un code UIC (priorité aux codes français 87xxxxxx). */
export function extractUicCode(value: string | null | undefined): string | null {
	if (!value) return null;
	const french = /(?<!\d)87\d{6}(?!\d)/.exec(value);
	if (french) return french[0];
	const prefixed = /:(?:SNCF|OCE)[^\s]*?(?<!\d)(\d{7,9})(?!\d)/i.exec(value);
	if (prefixed) return prefixed[1];
	const bare = /(?<!\d)(\d{8})(?!\d)/.exec(value);
	return bare ? bare[1] : null;
}

export function parseStopCodeUics(raw: string | null | undefined): string[] {
	if (!raw) return [];
	const result = new Set<string>();
	for (const part of raw.split(/[,;\s]+/)) {
		const uic = extractUicCode(part);
		if (uic) result.add(uic);
	}
	return Array.from(result);
}

/**
 * Extrait le code UIC d'un stop_point ou stop_area Navitia :
 * privilégie codes[{ type: 'UIC' }], puis tout code contenant un UIC, puis l'id.
 */
export function extractStopPointUic(
	stopPoint?: { id?: string; codes?: Array<{ type?: string; value?: string }> } | null
): string | null {
	if (!stopPoint) return null;
	const codes = Array.isArray(stopPoint.codes) ? stopPoint.codes : [];
	const explicitUic = codes.find((c) => c?.type?.toUpperCase() === 'UIC' && typeof c.value === 'string');
	if (explicitUic) {
		const parsed = extractUicCode(explicitUic.value) || explicitUic.value?.trim();
		if (parsed) return parsed;
	}
	for (const code of codes) {
		if (typeof code?.value !== 'string') continue;
		const parsed = extractUicCode(code.value);
		if (parsed) return parsed;
	}
	return extractUicCode(stopPoint.id);
}

/** Extrait un numéro de train depuis un ID Navitia (`ServiceJourney::SN18527FERRE_...` ou `ES9054...` → `'18527'` / `'9054'`). */
export function extractTrainNumberFromJourneyId(vehicleJourneyId?: string | null): string | null {
	if (!vehicleJourneyId) return null;
	const match = /ServiceJourney::[A-Z]{2}(\d+)/i.exec(vehicleJourneyId);
	return match ? match[1] : null;
}

const GENERIC_STOP_WORDS = new Set([
	'gare',
	'station',
	'sncf',
	'des',
	'les',
	'sur',
	'sous',
	'ste',
	'saint',
	'sainte'
]);

const NON_STATION_STOP_WORDS = new Set([
	'station',
	'sncf',
	'des',
	'les',
	'sur',
	'sous',
	'ste',
	'saint',
	'sainte'
]);

function significantTokens(normalized: string): string[] {
	const strict = normalized.split(' ').filter((token) => token.length >= 3 && !GENERIC_STOP_WORDS.has(token));
	if (strict.length >= 2) return strict;
	// Si le retrait de "gare" laisse un seul mot (ex: "Gare de Lyon" → ["lyon"]), on garde "gare" pour éviter les faux positifs.
	return normalized.split(' ').filter((token) => token.length >= 3 && !NON_STATION_STOP_WORDS.has(token));
}

/**
 * Compare un nom de point d'arrêt SIRI avec le nom de gare recherché.
 * Tous les mots significatifs recherchés doivent se retrouver (pas de match partiel).
 */
export function matchesStopName(stopPointName: string, searchedStopName: string | null): boolean {
	if (!searchedStopName || !stopPointName) return false;
	const point = normalizeText(decodeXmlEntities(stopPointName));
	const searched = normalizeText(decodeXmlEntities(searchedStopName));
	if (!point || !searched) return false;
	if (point === searched) return true;

	const searchedTokens = significantTokens(searched);
	if (searchedTokens.length === 0) return false;
	const pointTokens = significantTokens(point);

	if (searched.length >= 5 && ` ${point} `.includes(` ${searched} `)) return true;
	if (pointTokens.length >= 2 && ` ${searched} `.includes(` ${point} `)) return true;

	const pointTokenSet = new Set(pointTokens);
	return searchedTokens.every((token) => pointTokenSet.has(token));
}

// ---------------------------------------------------------------------------
// Modes de transport
// ---------------------------------------------------------------------------

const EXCLUDED_MODE_REGEX = /\b(rer|transilien|tramtrain|tram|tramway|metro|bus|car|autocar|navette|suburbanrail|suburbanrailway)\b/;
const EXPLICIT_TRAIN_REGEX = /\b(tgv|inoui|ouigo|lyria|eurostar|ice|intercites|ter|highspeedrail|interregionalrail|regionalrail)\b/;

/** Vrai pour les modes gérés par IDFM (RER, Transilien, tram, métro, bus…). */
export function isExcludedIdfmMode(
	productCategory?: string | null,
	commercialMode?: string | null,
	network?: string | null
): boolean {
	const haystack = normalizeText(`${productCategory ?? ''} ${commercialMode ?? ''} ${network ?? ''}`);
	if (!haystack) return false;
	if (EXPLICIT_TRAIN_REGEX.test(haystack)) return false;
	return EXCLUDED_MODE_REGEX.test(haystack);
}

export function formatSncfCommercialMode(
	commercialMode?: string | null,
	network?: string | null,
	productCategory?: string | null,
	lineName?: string | null
): string | null {
	const haystack = normalizeText(
		`${commercialMode ?? ''} ${network ?? ''} ${productCategory ?? ''} ${lineName ?? ''}`
	);
	if (!haystack) return null;
	if (/\bouigo\b/.test(haystack)) return 'OUIGO';
	if (/\binoui\b/.test(haystack)) return 'TGV INOUI';
	if (/\blyria\b/.test(haystack)) return 'Lyria';
	if (/\beurostar\b/.test(haystack)) return 'Eurostar';
	if (/\bice\b/.test(haystack)) return 'ICE';
	if (/\b(intercites|interregionalrail)\b/.test(haystack)) return 'Intercités';
	if (/\b(ter|regionalrail)\b/.test(haystack)) return 'TER';
	if (/\b(tgv|highspeedrail)\b/.test(haystack)) return 'TGV';
	return 'Train';
}

/** `Nantes (Nantes)` → `Nantes` ; garde la parenthèse si elle apporte une information. */
export function cleanNavitiaStationLabel(label: string | null | undefined): string {
	if (!label) return '';
	const trimmed = label.trim();
	const match = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(trimmed);
	if (!match) return trimmed;
	const outer = normalizeText(match[1]);
	const inner = normalizeText(match[2]);
	if (outer && inner && (outer === inner || outer.includes(inner))) {
		return match[1].trim();
	}
	return trimmed;
}

// ---------------------------------------------------------------------------
// SIRI Lite (flux XML national, lu en streaming)
// ---------------------------------------------------------------------------

const tagRegexCache = new Map<string, RegExp>();

export function extractTagValue(block: string, tagName: string): string | null {
	let regex = tagRegexCache.get(tagName);
	if (!regex) {
		regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`);
		tagRegexCache.set(tagName, regex);
	}
	const match = regex.exec(block);
	if (!match || !match[1]) return null;
	const value = decodeXmlEntities(match[1].trim());
	return value.length > 0 ? value : null;
}

function sanitizeMissionLabel(value: string | null): string | null {
	if (!value) return null;
	const cleaned = value.trim();
	if (!cleaned) return null;
	if (/^[A-Z]{2,8}:(Line|VehicleJourney)::/i.test(cleaned)) return null;
	return cleaned;
}

function isTrue(value: string | null): boolean {
	return (value ?? '').trim().toLowerCase() === 'true';
}

function firstIndexOfAny(block: string, needles: string[]): number {
	let best = -1;
	for (const needle of needles) {
		const idx = block.indexOf(needle);
		if (idx !== -1 && (best === -1 || idx < best)) best = idx;
	}
	return best;
}

function parseSiriCall(
	callType: 'recorded' | 'estimated',
	callBlock: string,
	isJourneyCancelled: boolean
): SiriParsedCall | null {
	const aimedArrivalTime = extractTagValue(callBlock, 'AimedArrivalTime');
	const aimedDepartureTime = extractTagValue(callBlock, 'AimedDepartureTime');
	const expectedArrivalTime =
		extractTagValue(callBlock, 'ExpectedArrivalTime') || extractTagValue(callBlock, 'ActualArrivalTime');
	const expectedDepartureTime =
		extractTagValue(callBlock, 'ExpectedDepartureTime') || extractTagValue(callBlock, 'ActualDepartureTime');
	const actualArrivalTime = extractTagValue(callBlock, 'ActualArrivalTime');
	const actualDepartureTime = extractTagValue(callBlock, 'ActualDepartureTime');

	if (!aimedArrivalTime && !aimedDepartureTime && !expectedArrivalTime && !expectedDepartureTime) {
		return null;
	}

	const stopPointRef = extractTagValue(callBlock, 'StopPointRef') || '';
	const arrivalStatus = (extractTagValue(callBlock, 'ArrivalStatus') || '').toLowerCase();
	const departureStatus = (extractTagValue(callBlock, 'DepartureStatus') || '').toLowerCase();

	return {
		callType,
		stopPointRef,
		uic: extractUicCode(stopPointRef),
		stopPointName: extractTagValue(callBlock, 'StopPointName') || '',
		aimedArrivalTime,
		expectedArrivalTime,
		aimedDepartureTime,
		expectedDepartureTime,
		arrivalPlatform: extractTagValue(callBlock, 'ArrivalPlatformName'),
		departurePlatform: extractTagValue(callBlock, 'DeparturePlatformName'),
		arrivalStatus,
		departureStatus,
		isCancelled:
			isJourneyCancelled ||
			isTrue(extractTagValue(callBlock, 'Cancellation')) ||
			arrivalStatus === 'cancelled' ||
			departureStatus === 'cancelled',
		isExtraCall: isTrue(extractTagValue(callBlock, 'ExtraCall')),
		vehicleAtStop:
			isTrue(extractTagValue(callBlock, 'VehicleAtStop')) ||
			(callType === 'recorded' && Boolean(actualArrivalTime) && !actualDepartureTime)
	};
}

/**
 * Analyse le contenu d'un <EstimatedVehicleJourney> (balises englobantes exclues).
 * Retourne null pour les modes IDFM (RER, Transilien, bus…) et les blocs vides.
 */
export function parseSiriJourneyBlock(journeyBlock: string): SiriParsedJourney | null {
	const firstCallIdx = firstIndexOfAny(journeyBlock, [
		'<RecordedCalls',
		'<EstimatedCalls',
		'<RecordedCall>',
		'<EstimatedCall>'
	]);
	const header = firstCallIdx === -1 ? journeyBlock : journeyBlock.slice(0, firstCallIdx);
	const pick = (tag: string) => extractTagValue(header, tag) ?? extractTagValue(journeyBlock, tag);

	const productCategory = pick('ProductCategoryRef') || '';
	if (isExcludedIdfmMode(productCategory)) return null;

	const publishedLineName = pick('PublishedLineName') || '';
	const lineRef = pick('LineRef') || '';
	const isJourneyCancelled = isTrue(extractTagValue(header, 'Cancellation'));

	const trainNumber =
		sanitizeMissionLabel(pick('TrainNumberRef')) ||
		sanitizeMissionLabel(pick('VehicleJourneyName')) ||
		(/^\d{3,6}$/.test(publishedLineName.trim()) ? publishedLineName.trim() : null);

	const calls: SiriParsedCall[] = [];
	const callRegex = /<(RecordedCall|EstimatedCall)>([\s\S]*?)<\/\1>/g;
	let callMatch = callRegex.exec(journeyBlock);
	while (callMatch) {
		const parsed = parseSiriCall(
			callMatch[1] === 'RecordedCall' ? 'recorded' : 'estimated',
			callMatch[2],
			isJourneyCancelled
		);
		if (parsed) calls.push(parsed);
		callMatch = callRegex.exec(journeyBlock);
	}
	if (calls.length === 0) return null;

	return {
		datedVehicleJourneyRef: pick('DatedVehicleJourneyRef'),
		trainNumber,
		lineRef,
		publishedLineName,
		productCategory,
		commercialMode: formatSncfCommercialMode(null, publishedLineName, productCategory),
		originName: pick('OriginName') || '',
		destinationName: pick('DestinationName') || '',
		isJourneyCancelled,
		calls
	};
}

export type SiriBlockMatcher = (rawJourneyBlock: string) => boolean;

const JOURNEY_OPEN = '<EstimatedVehicleJourney>';
const JOURNEY_CLOSE = '</EstimatedVehicleJourney>';

/**
 * Lit le flux SIRI chunk par chunk (jamais plus d'un bloc en mémoire, pas de response.text()).
 * `matcher` est un prédicat rapide sur le XML brut d'un trajet avant le parsing détaillé.
 */
export async function parseSiriJourneysFromStream(
	body: ReadableStream<Uint8Array> | null | undefined,
	matcher: SiriBlockMatcher
): Promise<SiriParsedJourney[]> {
	const journeys: SiriParsedJourney[] = [];
	if (!body) return journeys;

	const reader = body.getReader();
	const decoder = new TextDecoder('utf-8');
	let buffer = '';

	const drain = () => {
		let cursor = 0;
		for (;;) {
			const start = buffer.indexOf(JOURNEY_OPEN, cursor);
			if (start === -1) {
				// On garde une éventuelle balise ouvrante coupée en fin de chunk.
				cursor = Math.max(cursor, buffer.length - JOURNEY_OPEN.length + 1);
				break;
			}
			const end = buffer.indexOf(JOURNEY_CLOSE, start);
			if (end === -1) {
				cursor = start;
				break;
			}
			const inner = buffer.slice(start + JOURNEY_OPEN.length, end);
			if (matcher(inner)) {
				const parsed = parseSiriJourneyBlock(inner);
				if (parsed) journeys.push(parsed);
			}
			cursor = end + JOURNEY_CLOSE.length;
		}
		buffer = buffer.slice(cursor);
	};

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				buffer += decoder.decode();
				drain();
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			drain();
		}
	} catch {
		// Timeout / coupure réseau : on renvoie ce qui a déjà été lu.
	} finally {
		try {
			await reader.cancel();
		} catch {
			// ignoré
		}
	}

	return journeys;
}

export async function streamSiriJourneys(
	matcher: SiriBlockMatcher,
	options: { timeoutMs?: number; cacheTtl?: number } = {}
): Promise<SiriParsedJourney[]> {
	const { timeoutMs = 6000, cacheTtl = 45 } = options;
	try {
		const init: CfRequestInit = {
			headers: { Accept: 'application/xml,text/xml' },
			signal: AbortSignal.timeout(timeoutMs)
		};
		if (cacheTtl > 0) {
			init.cf = { cacheEverything: true, cacheTtl };
		}
		const response = await fetch(SIRI_LITE_URL, init);
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			return [];
		}
		return await parseSiriJourneysFromStream(response.body, matcher);
	} catch {
		return [];
	}
}

/** Prédicat rapide pour retrouver les trajets passant par une gare (UIC ou nom). */
export function createStopBlockMatcher(stopCodeUics: string[], stopName: string | null): SiriBlockMatcher {
	if (stopCodeUics.length > 0) {
		return (raw) => stopCodeUics.some((uic) => raw.includes(uic));
	}
	if (stopName) {
		const tokens = significantTokens(normalizeText(decodeXmlEntities(stopName)));
		if (tokens.length > 0) {
			return (raw) => {
				const lower = raw.toLowerCase();
				const stripped = normalizeText(lower);
				return tokens.every((token) => stripped.includes(token) || lower.includes(token));
			};
		}
	}
	return () => false;
}

/** Prédicat rapide pour retrouver un trajet précis (référence SIRI et/ou numéro de train). */
export function createJourneyBlockMatcher(journeyRef: string | null, trainNumber: string | null): SiriBlockMatcher {
	return (raw) => {
		if (journeyRef && raw.includes(journeyRef)) return true;
		if (trainNumber && raw.includes(`>${trainNumber}<`)) return true;
		return false;
	};
}

export function callMatchesStop(
	call: SiriParsedCall,
	stopCodeUics: string[],
	stopName: string | null
): boolean {
	if (stopCodeUics.length > 0 && call.uic) {
		return stopCodeUics.some(
			(uic) => call.uic === uic || (call.stopPointRef !== '' && call.stopPointRef.includes(uic))
		);
	}
	if (
		stopCodeUics.some(
			(uic) => call.uic === uic || (call.stopPointRef !== '' && call.stopPointRef.includes(uic))
		)
	) {
		return true;
	}
	return Boolean(stopName) && matchesStopName(call.stopPointName, stopName);
}

/** Convertit les trajets SIRI en horaires (départs + arrivées) pour une gare donnée. */
export function siriJourneysToSchedules(
	journeys: SiriParsedJourney[],
	stopCodeUics: string[],
	stopName: string | null
): SncfSchedule[] {
	const schedules: SncfSchedule[] = [];
	const primaryUic = stopCodeUics[0] ?? null;

	for (const journey of journeys) {
		const hasAddedStop = journey.calls.some((call) => call.isExtraCall);
		const hasDeletedStop =
			!journey.isJourneyCancelled && journey.calls.some((call) => call.isCancelled);

		journey.calls.forEach((call, index) => {
			if (!callMatchesStop(call, stopCodeUics, stopName)) return;

			const base = {
				journeyNote: journey.trainNumber,
				trainNumber: journey.trainNumber,
				commercialMode: journey.commercialMode,
				vehicleJourneyRef: journey.datedVehicleJourneyRef ?? undefined,
				vehicleAtStop: call.vehicleAtStop,
				isRealtime: true,
				isCancelled: call.isCancelled,
				hasAddedStop,
				hasDeletedStop,
				stopCodeUic: primaryUic ?? call.uic,
				dataSource: 'sncf' as const,
				source: 'sncf-siri-lite' as const
			};

			const isLastCall = index === journey.calls.length - 1 && journey.calls.length > 1;
			const depAimed = call.aimedDepartureTime || call.expectedDepartureTime;
			if (depAimed && !isLastCall) {
				const expected = call.expectedDepartureTime || call.aimedDepartureTime || undefined;
				schedules.push({
					...base,
					type: 'departure',
					destination: journey.destinationName || 'Destination inconnue',
					aimedTime: depAimed,
					expectedTime: expected,
					delayMinutes: calculateDelayMinutes(call.aimedDepartureTime, expected),
					platform: call.departurePlatform || '-'
				});
			}

			const arrAimed = call.aimedArrivalTime || call.expectedArrivalTime;
			if (arrAimed) {
				const expected = call.expectedArrivalTime || call.aimedArrivalTime || undefined;
				schedules.push({
					...base,
					type: 'arrival',
					origin: journey.originName || 'Origine inconnue',
					aimedTime: arrAimed,
					expectedTime: expected,
					delayMinutes: calculateDelayMinutes(call.aimedArrivalTime, expected),
					platform: call.arrivalPlatform || '-'
				});
			}
		});
	}

	return schedules;
}

// ---------------------------------------------------------------------------
// Fusion Navitia + SIRI
// ---------------------------------------------------------------------------

function sameCounterpart(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return true;
	return matchesStopName(a, b) || matchesStopName(b, a);
}

function isSameJourney(a: SncfSchedule, b: SncfSchedule): boolean {
	if (a.type !== b.type) return false;
	const ta = Date.parse(a.aimedTime);
	const tb = Date.parse(b.aimedTime);
	if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
	const diff = Math.abs(ta - tb);

	if (a.trainNumber && b.trainNumber) {
		return a.trainNumber === b.trainNumber && diff <= 10 * 60 * 1000;
	}
	if (diff > 2 * 60 * 1000) return false;
	return a.type === 'departure'
		? sameCounterpart(a.destination, b.destination)
		: sameCounterpart(a.origin, b.origin);
}

function enrichWithSiri(nav: SncfSchedule, siri: SncfSchedule): SncfSchedule {
	const merged: SncfSchedule = { ...nav, source: 'sncf-hybrid' };

	if ((!merged.platform || merged.platform === '-') && siri.platform && siri.platform !== '-') {
		merged.platform = siri.platform;
	}
	merged.vehicleAtStop = nav.vehicleAtStop || siri.vehicleAtStop;
	merged.isCancelled = nav.isCancelled || siri.isCancelled;
	merged.hasDeletedStop = Boolean(nav.hasDeletedStop || siri.hasDeletedStop);
	merged.hasAddedStop = Boolean(nav.hasAddedStop || siri.hasAddedStop);

	if (siri.expectedTime && !siri.isCancelled) {
		merged.expectedTime = siri.expectedTime;
		merged.isRealtime = true;
		merged.delayMinutes = calculateDelayMinutes(nav.aimedTime, siri.expectedTime);
	}

	if (nav.type === 'arrival' && siri.origin && siri.origin !== 'Origine inconnue') {
		merged.origin = siri.origin;
	}
	if (nav.type === 'departure' && !merged.destination && siri.destination) {
		merged.destination = siri.destination;
	}
	merged.trainNumber = nav.trainNumber || siri.trainNumber;
	merged.journeyNote = nav.journeyNote || siri.journeyNote;
	merged.commercialMode =
		nav.commercialMode && nav.commercialMode !== 'Train'
			? nav.commercialMode
			: siri.commercialMode || nav.commercialMode;
	return merged;
}

/**
 * Fusionne les horaires Navitia (couverture large, identifiants) avec le temps réel SIRI
 * (quais, train à quai, retards à jour), déduplique, filtre le passé et limite séparément
 * les départs et les arrivées.
 */
export function mergeSncfSchedules(
	navitia: SncfSchedule[],
	siriJourneys: SiriParsedJourney[],
	stopCodeUics: string[],
	stopName: string | null,
	limitPerType: number,
	nowMs: number = Date.now()
): SncfSchedule[] {
	const siriSchedules = siriJourneysToSchedules(siriJourneys, stopCodeUics, stopName);
	const usedSiri = new Set<number>();

	const merged: SncfSchedule[] = navitia.map((nav) => {
		const idx = siriSchedules.findIndex((siri, i) => !usedSiri.has(i) && isSameJourney(nav, siri));
		if (idx === -1) return nav;
		usedSiri.add(idx);
		return enrichWithSiri(nav, siriSchedules[idx]);
	});

	siriSchedules.forEach((siri, i) => {
		if (!usedSiri.has(i)) merged.push(siri);
	});

	const unique = new Map<string, SncfSchedule>();
	for (const schedule of merged) {
		const key = [
			schedule.type,
			schedule.trainNumber || '',
			schedule.aimedTime,
			normalizeText(schedule.destination || schedule.origin || '')
		].join('|');
		if (!unique.has(key)) unique.set(key, schedule);
	}

	const upcoming = Array.from(unique.values())
		.filter((schedule) => {
			const ts = getScheduleTimestamp(schedule);
			return ts !== null && ts >= nowMs - RECENT_PAST_TOLERANCE_MS;
		})
		.sort((a, b) => (getScheduleTimestamp(a) ?? 0) - (getScheduleTimestamp(b) ?? 0));

	const departures = upcoming.filter((s) => s.type === 'departure').slice(0, limitPerType);
	const arrivals = upcoming.filter((s) => s.type === 'arrival').slice(0, limitPerType);

	return [...departures, ...arrivals].sort(
		(a, b) => (getScheduleTimestamp(a) ?? 0) - (getScheduleTimestamp(b) ?? 0)
	);
}

// ---------------------------------------------------------------------------
// Perturbations Navitia
// ---------------------------------------------------------------------------

export function getStopIdentifiers(
	stop: { id?: string; codes?: Array<{ type?: string; value?: string }> } | undefined
): Set<string> {
	const identifiers = new Set<string>();
	if (!stop) return identifiers;
	if (stop.id) {
		identifiers.add(`id:${stop.id.toLowerCase()}`);
		const uic = extractUicCode(stop.id);
		if (uic) identifiers.add(`uic:${uic}`);
	}
	for (const code of stop.codes ?? []) {
		if (code.type && code.value) {
			identifiers.add(`code:${code.type.toLowerCase()}:${code.value.toLowerCase()}`);
			const uic = extractUicCode(code.value);
			if (uic) identifiers.add(`uic:${uic}`);
		}
	}
	return identifiers;
}

function disruptionId(disruption: NavitiaDisruption): string {
	return String(disruption.disruption_id || disruption.id || '');
}

function disruptionApplies(
	disruption: NavitiaDisruption,
	vehicleJourneyId: string | undefined,
	linkedDisruptionIds: Set<string> | undefined
): boolean {
	if (disruption.status && disruption.status !== 'active') return false;
	if (linkedDisruptionIds) return linkedDisruptionIds.has(disruptionId(disruption));
	if (!vehicleJourneyId) return true;

	const wanted = vehicleJourneyId.toLowerCase();
	return (disruption.impacted_objects ?? []).some((object) => {
		const ids = [object.pt_object?.id, object.pt_object?.trip?.id]
			.filter((id): id is string => Boolean(id))
			.map((id) => id.toLowerCase());
		return ids.some((id) => id.length >= 5 && (wanted.includes(id) || id.includes(wanted)));
	});
}

export function stripHtml(value: string): string {
	return decodeXmlEntities(value.replace(/<[^>]*>/g, ' '))
		.replace(/\s+/g, ' ')
		.trim();
}

function pickMessageText(disruption: NavitiaDisruption): string | null {
	const messages = Array.isArray(disruption.messages) ? disruption.messages : [];
	const byType = (type: string) =>
		messages.find((m) => m.text && m.channel?.types?.includes(type))?.text ?? null;
	const text =
		byType('title') ||
		byType('pids') ||
		byType('web') ||
		messages.find((m) => m.text)?.text ||
		null;
	return text ? stripHtml(text) : null;
}

export function analyzeJourneyDisruptions(
	disruptions: NavitiaDisruption[],
	vehicleJourneyId?: string,
	linkedDisruptionIds?: Set<string>
): JourneyDisruptionAnalysis {
	const result: JourneyDisruptionAnalysis = {
		isCancelled: false,
		hasDeletedStop: false,
		hasAddedStop: false,
		deletedStopIds: new Set(),
		addedStops: [],
		modifiedStops: [],
		reason: null,
		severityEffect: null
	};

	for (const disruption of disruptions) {
		if (!disruptionApplies(disruption, vehicleJourneyId, linkedDisruptionIds)) continue;

		const effect = (disruption.severity?.effect || '').toUpperCase();
		if (effect === 'NO_SERVICE') result.isCancelled = true;
		if (!result.severityEffect && effect) result.severityEffect = effect;
		if (!result.reason) {
			result.reason = disruption.cause?.trim() || pickMessageText(disruption);
		}

		for (const object of disruption.impacted_objects ?? []) {
			for (const stop of object.impacted_stops ?? []) {
				const effects = [stop.stop_time_effect, stop.arrival_status, stop.departure_status].map((v) =>
					(v || '').toLowerCase()
				);
				if (effects.includes('deleted')) {
					result.hasDeletedStop = true;
					for (const id of getStopIdentifiers(stop.stop_point)) result.deletedStopIds.add(id);
				} else if (effects.includes('added')) {
					result.hasAddedStop = true;
					result.addedStops.push(stop);
				} else {
					result.modifiedStops.push(stop);
				}
			}
		}
	}

	if (result.reason) {
		result.reason = result.reason.length > 160 ? `${result.reason.slice(0, 157)}…` : result.reason;
	}
	return result;
}

function normalizeSeverityColor(color: string | undefined, effect: string): string {
	const cleaned = (color || '').trim();
	if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `#${cleaned}`;
	if (/^#[0-9a-fA-F]{3,8}$/.test(cleaned)) return cleaned;
	if (effect === 'NO_SERVICE') return '#DC2626';
	if (effect === 'SIGNIFICANT_DELAYS' || effect === 'REDUCED_SERVICE' || effect === 'MODIFIED_SERVICE') {
		return '#EA580C';
	}
	return '#2563EB';
}

function isIdfmOnlyDisruption(raw: any): boolean {
	const objects: any[] = Array.isArray(raw?.impacted_objects) ? raw.impacted_objects : [];
	if (objects.length === 0) return false;
	const ids = objects
		.map((obj) => String(obj?.pt_object?.id || obj?.pt_object?.trip?.id || ''))
		.filter(Boolean);
	if (ids.length === 0) return false;
	return ids.every((id) => /:IDFM:/i.test(id));
}

/**
 * Rend les perturbations SNCF compatibles avec parseDisruptionsData côté client
 * (canaux de message, couleur #hex, période d'application, identifiant).
 */
export function normalizeSncfDisruptions(
	rawDisruptions: any[],
	nowMs: number = Date.now(),
	excludeIdfmOnly = true
): any[] {
	const seen = new Set<string>();
	const result: any[] = [];

	for (const raw of Array.isArray(rawDisruptions) ? rawDisruptions : []) {
		if (!raw || typeof raw !== 'object') continue;
		if (raw.status && raw.status !== 'active') continue;
		if (excludeIdfmOnly && isIdfmOnlyDisruption(raw)) continue;

		const id = String(raw.disruption_id || raw.id || '');
		if (id) {
			if (seen.has(id)) continue;
			seen.add(id);
		}

		const severity = raw.severity && typeof raw.severity === 'object' ? raw.severity : {};
		const effect = String(severity.effect || '').toUpperCase();
		const impactedObject = raw.impacted_objects?.[0]?.pt_object;
		const summary: string =
			raw.cause ||
			severity.name ||
			impactedObject?.name ||
			impactedObject?.trip?.name ||
			'Perturbation SNCF';

		const messages: Array<{ text: string; channel: { types: string[] } }> = Array.isArray(raw.messages)
			? raw.messages.filter((m: any) => m && typeof m.text === 'string' && m.text.trim())
			: [];
		const textFor = (type: string): string | undefined =>
			messages.find((m) => m.channel?.types?.includes(type))?.text;

		const baseText =
			textFor('title') ||
			textFor('web') ||
			textFor('pids') ||
			textFor('moteur') ||
			textFor('notification') ||
			textFor('sms') ||
			textFor('mobile') ||
			messages[0]?.text ||
			summary;

		const normalizedMessages = [...messages];
		const hasType = (type: string) => messages.some((m) => m.channel?.types?.includes(type));
		if (!hasType('title') && !hasType('pids')) {
			const short = stripHtml(baseText);
			normalizedMessages.push({
				text: short.length > 220 ? `${short.slice(0, 217)}…` : short,
				channel: { types: ['title'] }
			});
		}
		if (!hasType('web')) {
			normalizedMessages.push({ text: baseText, channel: { types: ['web'] } });
		}

		let applicationPeriods = Array.isArray(raw.application_periods)
			? raw.application_periods.filter((p: any) => p?.begin && p?.end)
			: [];
		if (applicationPeriods.length === 0) {
			applicationPeriods = [
				{
					begin: formatNavitiaParisDateTime(nowMs - 60 * 60 * 1000),
					end: formatNavitiaParisDateTime(nowMs + 2 * 60 * 60 * 1000)
				}
			];
		}

		result.push({
			...raw,
			disruption_id: id || undefined,
			status: 'active',
			severity: {
				...severity,
				name: severity.name || 'Information',
				color: normalizeSeverityColor(severity.color, effect)
			},
			messages: normalizedMessages,
			application_periods: applicationPeriods,
			tags: Array.isArray(raw.tags) ? raw.tags : []
		});
	}

	return result;
}

// ---------------------------------------------------------------------------
// Horaires Navitia (departures / arrivals)
// ---------------------------------------------------------------------------

function originFromRouteName(routeName: string | undefined): string | undefined {
	if (!routeName) return undefined;
	const parts = routeName.split(/\s+(?:-|->|→)\s+/).map((p) => p.trim()).filter(Boolean);
	if (parts.length < 2) return undefined;
	return cleanNavitiaStationLabel(parts[0]);
}

function numericTrainNumber(value: string | null | undefined): string | null {
	const cleaned = sanitizeMissionLabel(value ?? null);
	return cleaned && /^\d{3,6}$/.test(cleaned) ? cleaned : null;
}

export function navitiaItemsToSchedules(
	data: any,
	type: 'departure' | 'arrival',
	stopCodeUic: string | null
): SncfSchedule[] {
	const items: any[] = Array.isArray(data?.[type === 'departure' ? 'departures' : 'arrivals'])
		? data[type === 'departure' ? 'departures' : 'arrivals']
		: [];
	const disruptions: NavitiaDisruption[] = Array.isArray(data?.disruptions) ? data.disruptions : [];
	const schedules: SncfSchedule[] = [];

	for (const item of items) {
		const info = item?.display_informations || {};
		if (isExcludedIdfmMode(info.physical_mode, info.commercial_mode, info.network)) continue;

		const links: any[] = Array.isArray(item?.links) ? item.links : [];
		const vehicleJourneyRef: string | undefined = links.find((l) => l?.type === 'vehicle_journey')?.id;
		// Les trajets IDFM (Transilien/RER) sur les pôles multimodaux sont déjà gérés par /api/idfm/*
		if (vehicleJourneyRef && vehicleJourneyRef.startsWith('vehicle_journey:IDFM:')) continue;

		const stopDateTime = item?.stop_date_time || {};
		const baseDt = type === 'departure' ? stopDateTime.base_departure_date_time : stopDateTime.base_arrival_date_time;
		const realDt = type === 'departure' ? stopDateTime.departure_date_time : stopDateTime.arrival_date_time;
		const aimedTime = navitiaDateTimeToIso(baseDt || realDt);
		if (!aimedTime) continue;
		const realIso = navitiaDateTimeToIso(realDt);

		const isRealtime =
			stopDateTime.data_freshness === 'realtime' || (Boolean(baseDt) && Boolean(realDt) && baseDt !== realDt);

		const linkedDisruptionIds = new Set<string>(
			links.filter((l) => l?.type === 'disruption' && l?.id).map((l) => String(l.id))
		);
		const analysis = analyzeJourneyDisruptions(disruptions, undefined, linkedDisruptionIds);

		const trainNumber: string | null =
			numericTrainNumber(info.headsign) ||
			numericTrainNumber(info.trip_short_name) ||
			extractTrainNumberFromJourneyId(vehicleJourneyRef);
		const delayMinutes = isRealtime ? calculateDelayMinutes(aimedTime, realIso) : null;
		const itemUic = extractStopPointUic(item?.stop_point) || stopCodeUic;

		const schedule: SncfSchedule = {
			type,
			aimedTime,
			expectedTime: isRealtime && realIso ? realIso : undefined,
			platform: item?.stop_point?.platform_code || '-',
			isCancelled: analysis.isCancelled,
			journeyNote: trainNumber,
			trainNumber,
			commercialMode: formatSncfCommercialMode(
				info.commercial_mode,
				info.network,
				info.physical_mode,
				info.name || item?.route?.line?.name
			),
			vehicleAtStop: false,
			vehicleJourneyRef,
			isRealtime,
			delayMinutes,
			disruptionReason: analysis.reason,
			hasDeletedStop: analysis.hasDeletedStop,
			hasAddedStop: analysis.hasAddedStop,
			stopCodeUic: itemUic,
			dataSource: 'sncf',
			source: 'sncf-navitia'
		};

		if (type === 'departure') {
			schedule.destination = cleanNavitiaStationLabel(info.direction) || 'Destination inconnue';
		} else {
			schedule.origin = originFromRouteName(item?.route?.name) || 'Origine inconnue';
		}
		schedules.push(schedule);
	}

	return schedules;
}
