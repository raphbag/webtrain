import type { APIRoute } from 'astro';
import { env } from "cloudflare:workers";

export const prerender = false;

const NAVITIA_API_URL = 'https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia/trips/';
const SIRI_ET_URL = 'https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable';

interface NavitiaStopTime {
	stop_point?: {
		id?: string;
		name?: string;
		codes?: Array<{ type?: string; value?: string }>;
	};
	arrival_time?: string | null;
	departure_time?: string | null;
	skipped_stop?: boolean;
	pickup_allowed?: boolean;
	drop_off_allowed?: boolean;
}

interface NavitiaImpactedStop {
	stop_point?: {
		id?: string;
		name?: string;
		codes?: Array<{ type?: string; value?: string }>;
	};
	stop_time_effect?: string;
	arrival_status?: string;
	departure_status?: string;
	base_arrival_time?: string;
	base_departure_time?: string;
	amended_arrival_time?: string;
	amended_departure_time?: string;
}

interface NavitiaDisruption {
	status?: string;
	severity?: { name?: string };
	impacted_objects?: Array<{
		pt_object?: { id?: string; trip?: { id?: string } };
		impacted_stops?: NavitiaImpactedStop[];
	}>;
}

interface NavitiaJourney {
	id: string;
	name?: string;
	journey_pattern?: {
		route?: {
			line?: { id?: string; name?: string; code?: string };
		};
	};
	stop_times?: NavitiaStopTime[];
}

interface NavitiaJourneyResponse {
	vehicle_journeys?: NavitiaJourney[];
	disruptions?: NavitiaDisruption[];
}

interface NavitiaJourneyResult {
	journey: NavitiaJourney;
	disruptions: NavitiaDisruption[];
}

interface SiriEstimatedCall {
	StopPointRef?: { value?: string };
	DestinationDisplay?: Array<{ value?: string }>;
	ArrivalStopAssignment?: { ExpectedQuayRef?: { value?: string } };
	DepartureStopAssignment?: { ExpectedQuayRef?: { value?: string } };
	DeparturePlatformName?: { value?: string };
	ArrivalPlatformName?: { value?: string };
	DepartureStatus?: string;
	ArrivalStatus?: string;
	AimedArrivalTime?: string;
	ExpectedArrivalTime?: string;
	AimedDepartureTime?: string;
	ExpectedDepartureTime?: string;
	ArrivalProximityText?: { value?: string };
}

interface SiriEstimatedVehicleJourney {
	DatedVehicleJourneyRef?: { value?: string };
	EstimatedCalls?: {
		EstimatedCall?: SiriEstimatedCall[];
	};
}

/** Convertit une date ISO UTC (ex: 2026-10-31T18:43:40.000Z) en heure locale Europe/Paris au format HHMMSS */
function isoToParisHHMMSS(isoStr: string | null | undefined): string | null {
	if (!isoStr) return null;
	const d = new Date(isoStr);
	if (isNaN(d.getTime())) return null;
	const parts = new Intl.DateTimeFormat('fr-FR', {
		timeZone: 'Europe/Paris',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false
	}).formatToParts(d);
	const h = parts.find((p) => p.type === 'hour')?.value || '00';
	const m = parts.find((p) => p.type === 'minute')?.value || '00';
	const s = parts.find((p) => p.type === 'second')?.value || '00';
	return `${h}${m}${s}`;
}

function cleanTime(time: string | null | undefined): string | null {
	if (!time || time === '000000') return null;
	return time;
}

function calculateDelayMinutes(aimedTime: string | null | undefined, expectedTime: string | null | undefined): number | null {
	if (!aimedTime || !expectedTime) return null;
	const aimedTimestamp = Date.parse(aimedTime);
	const expectedTimestamp = Date.parse(expectedTime);
	if (!Number.isFinite(aimedTimestamp) || !Number.isFinite(expectedTimestamp)) return null;
	return Math.round((expectedTimestamp - aimedTimestamp) / 60000);
}

function extractNumericId(str: string | null | undefined): string | null {
	if (!str) return null;
	const m = str.match(/\d+/);
	return m ? m[0] : null;
}

function cleanLineCode(raw: string | null | undefined): string | null {
	if (!raw) return null;
	return raw
		.replace(/^STIF:Line::/i, '')
		.replace(/^Line::/i, '')
		.replace(/^line:IDFM:/i, '')
		.replace(/^line:/i, '')
		.replace(/:$/, '')
		.trim();
}

function getStopIdentifiers(stop: NavitiaStopTime['stop_point'] | NavitiaImpactedStop['stop_point']): Set<string> {
	const identifiers = new Set<string>();
	if (!stop) return identifiers;

	if (stop.id) identifiers.add(`id:${stop.id.toLowerCase()}`);
	for (const code of stop.codes ?? []) {
		if (code.type && code.value) {
			identifiers.add(`code:${code.type.toLowerCase()}:${code.value.toLowerCase()}`);
		}
	}

	return identifiers;
}

function getDeletedStops(disruptions: NavitiaDisruption[], vehicleJourneyId: string): NavitiaImpactedStop[] {
	const normalizedUuid = vehicleJourneyId.toLowerCase();
	const deletedStops: NavitiaImpactedStop[] = [];

	for (const disruption of disruptions) {
		if (disruption.status && disruption.status !== 'active') continue;

		for (const impactedObject of disruption.impacted_objects ?? []) {
			const impactedTripId = impactedObject.pt_object?.trip?.id ?? impactedObject.pt_object?.id ?? '';
			if (!impactedTripId.toLowerCase().includes(normalizedUuid)) continue;

			for (const impactedStop of impactedObject.impacted_stops ?? []) {
				const isDeleted =
					impactedStop.stop_time_effect?.toLowerCase() === 'deleted' ||
					impactedStop.arrival_status?.toLowerCase() === 'deleted' ||
					impactedStop.departure_status?.toLowerCase() === 'deleted';
				if (!isDeleted) continue;

				deletedStops.push(impactedStop);
			}
		}
	}

	return deletedStops;
}

function getAddedStops(disruptions: NavitiaDisruption[], vehicleJourneyId: string): NavitiaImpactedStop[] {
	const normalizedUuid = vehicleJourneyId.toLowerCase();
	const addedStops: NavitiaImpactedStop[] = [];

	for (const disruption of disruptions) {
		if (disruption.status && disruption.status !== 'active') continue;

		for (const impactedObject of disruption.impacted_objects ?? []) {
			const impactedTripId = impactedObject.pt_object?.trip?.id ?? impactedObject.pt_object?.id ?? '';
			if (!impactedTripId.toLowerCase().includes(normalizedUuid)) continue;

			for (const impactedStop of impactedObject.impacted_stops ?? []) {
				const isAdded =
					impactedStop.stop_time_effect?.toLowerCase() === 'added' ||
					impactedStop.arrival_status?.toLowerCase() === 'added' ||
					impactedStop.departure_status?.toLowerCase() === 'added';
				if (!isAdded) continue;

				addedStops.push(impactedStop);
			}
		}
	}

	return addedStops;
}

function json(body: unknown, status = 200, cacheSeconds = 15): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': `public, s-maxage=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 2}`
		}
	});
}

async function fetchNavitiaJourney(tripId: string, apiKey: string): Promise<NavitiaJourneyResult | null> {
	const apiUrl = `${NAVITIA_API_URL}${encodeURIComponent(tripId)}/vehicle_journeys?data_freshness=realtime`;
	try {
		const response = await fetch(apiUrl, { headers: { apikey: apiKey } });
		if (!response.ok) return null;
		const data = (await response.json()) as NavitiaJourneyResponse;
		const journeys = data.vehicle_journeys ?? [];
		const journey =
			journeys.find((item) => item.id.includes(':RealTime:') || item.id.includes(':Adapted:')) ??
			journeys.find((item) => !item.id.includes(':RealTime:') && !item.id.includes(':Adapted:')) ??
			journeys[0];
		return journey ? { journey, disruptions: data.disruptions ?? [] } : null;
	} catch {
		return null;
	}
}

async function fetchSiriTimetable(lineCode: string, apiKey: string): Promise<SiriEstimatedVehicleJourney[]> {
	const lineRef = `STIF:Line::${lineCode}:`;
	const apiUrl = `${SIRI_ET_URL}?LineRef=${encodeURIComponent(lineRef)}`;
	try {
		const response = await fetch(apiUrl, { headers: { apikey: apiKey } });
		if (!response.ok) return [];
		const data = (await response.json()) as any;
		const delivery = data?.Siri?.ServiceDelivery?.EstimatedTimetableDelivery?.[0];
		const frames = delivery?.EstimatedJourneyVersionFrame || [];
		const journeys: SiriEstimatedVehicleJourney[] = [];
		for (const frame of frames) {
			const list = frame?.EstimatedVehicleJourney;
			if (Array.isArray(list)) journeys.push(...list);
			else if (list) journeys.push(list);
		}
		return journeys;
	} catch {
		return [];
	}
}

export const GET: APIRoute = async ({ url }) => {
	try {
		const API_KEY = env.IDFM_API_KEY;
		const vehicleJourneyId = url.searchParams.get('id'); // format: UUID
		const lineParam = url.searchParams.get('line'); // e.g. C01728
		const summaryOnly = url.searchParams.get('summary') === '1';

		if (!vehicleJourneyId) {
			return json({ error: 'id requis' }, 400);
		}

		const tripId = `IDFM:TN:SNCF:${vehicleJourneyId}`;
		const cleanedLineParam = cleanLineCode(lineParam);

		// Si la ligne est passée en paramètre, on lance Navitia et SIRI ET en parallèle immédiatement
		const navitiaPromise = fetchNavitiaJourney(tripId, API_KEY);
		const siriPromise = !summaryOnly && cleanedLineParam
			? fetchSiriTimetable(cleanedLineParam, API_KEY)
			: Promise.resolve([]);

		let [navitiaResult, siriJourneys] = await Promise.all([navitiaPromise, siriPromise]);

		if (!navitiaResult) {
			return json({ error: 'Trajet non trouvé' }, 404);
		}

		const { journey: navitiaJourney, disruptions } = navitiaResult;

		// Si lineParam n'était pas fourni ou invalide, déduire la ligne depuis la réponse Navitia
		if (!summaryOnly && siriJourneys.length === 0) {
			const deducedLine = cleanLineCode(navitiaJourney.journey_pattern?.route?.line?.id);
			if (deducedLine && deducedLine !== cleanedLineParam) {
				siriJourneys = await fetchSiriTimetable(deducedLine, API_KEY);
			}
		}

		// Trouver le train dans le flux SIRI via l'UUID
		const normalizedUuid = vehicleJourneyId.toLowerCase();
		const matchingSiriJourney = siriJourneys.find((j) => {
			const ref = j.DatedVehicleJourneyRef?.value || '';
			return ref.toLowerCase().includes(normalizedUuid);
		});

		// Indexer les EstimatedCalls de ce train par ID numérique de gare / quai
		const siriCallsByStopId = new Map<string, SiriEstimatedCall>();
		if (matchingSiriJourney?.EstimatedCalls?.EstimatedCall) {
			for (const call of matchingSiriJourney.EstimatedCalls.EstimatedCall) {
				const spId = extractNumericId(call.StopPointRef?.value);
				if (spId) siriCallsByStopId.set(spId, call);

				const quayId =
					extractNumericId(call.ArrivalStopAssignment?.ExpectedQuayRef?.value) ||
					extractNumericId(call.DepartureStopAssignment?.ExpectedQuayRef?.value);
				if (quayId) siriCallsByStopId.set(quayId, call);
			}
		}

		// Les suppressions et ajouts sont extraits des disruptions du vehicle journey.
		const deletedStops = getDeletedStops(disruptions, vehicleJourneyId);
		const addedStops = getAddedStops(disruptions, vehicleJourneyId);

		const deletedStopIds = new Set<string>();
		for (const deletedStop of deletedStops) {
			for (const id of getStopIdentifiers(deletedStop.stop_point)) {
				deletedStopIds.add(id);
			}
		}

		// Créer un Set des identifiants d'arrêts ajoutés pour comparaison
		const addedStopIds = new Set<string>();
		for (const addedStop of addedStops) {
			const identifiers = getStopIdentifiers(addedStop.stop_point);
			for (const id of identifiers) {
				addedStopIds.add(id);
			}
		}

		// Comparaison arrêt par arrêt (et non identifiant par identifiant) : un arrêt à la fois
		// supprimé et ajouté (ex: changement de quai temps réel) n'est ni supprimé ni ajouté.
		const hasDeletedStop = deletedStops.some((stop) => {
			const identifiers = getStopIdentifiers(stop.stop_point);
			return identifiers.size > 0 && ![...identifiers].some((id) => addedStopIds.has(id));
		});
		const hasAddedStop = addedStops.some((stop) => {
			const identifiers = getStopIdentifiers(stop.stop_point);
			return identifiers.size > 0 && ![...identifiers].some((id) => deletedStopIds.has(id));
		});

		if (summaryOnly) {
			return json({
				hasDeletedStop,
				hasAddedStop
			}, 200, 120);
		}

		// Créer un index des arrêts ajoutés par leurs identifiants
		const addedStopsByIdentifier = new Map<string, NavitiaImpactedStop>();
		for (const addedStop of addedStops) {
			const identifiers = getStopIdentifiers(addedStop.stop_point);
			for (const id of identifiers) {
				addedStopsByIdentifier.set(id, addedStop);
			}
		}

		// Fusionner : Navitia donne l'ordre et le tracé complet, SIRI donne le temps réel et les quais
		const stops = (navitiaJourney.stop_times ?? [])
			.map((st) => {
				const pickupAllowed = st.pickup_allowed !== false;
				const dropOffAllowed = st.drop_off_allowed !== false;
				const isSkipped = st.skipped_stop === true || (!pickupAllowed && !dropOffAllowed);
				const stopIdentifiers = getStopIdentifiers(st.stop_point);

				// Vérifier si cet arrêt est marqué comme "ajouté" dans les disruptions
				let isInAddedList = false;
				let addedStopData: NavitiaImpactedStop | undefined;
				for (const id of stopIdentifiers) {
					if (addedStopsByIdentifier.has(id)) {
						isInAddedList = true;
						addedStopData = addedStopsByIdentifier.get(id);
						break;
					}
				}

				// Vérifier si cet arrêt est dans la liste des suppressions
				const isInDeletedList = [...stopIdentifiers].some((id) => deletedStopIds.has(id));

				// Un arrêt à la fois supprimé ET ajouté = modification normale, pas de badge
				// Un arrêt uniquement supprimé = badge orange "supprimé"
				// Un arrêt uniquement ajouté = badge vert "ajouté"
				const isDeletedOnly = isInDeletedList && !isInAddedList;
				const isAddedOnly = isInAddedList && !isInDeletedList;

				// Rechercher la correspondance dans les appels SIRI
				const stopId = extractNumericId(st.stop_point?.id);
				let siriCall = stopId ? siriCallsByStopId.get(stopId) : undefined;
				if (!siriCall && st.stop_point?.codes) {
					for (const code of st.stop_point.codes) {
						const cid = extractNumericId(code.value);
						if (cid && siriCallsByStopId.has(cid)) {
							siriCall = siriCallsByStopId.get(cid);
							break;
						}
					}
				}

				const navDep = cleanTime(st.departure_time);
				const navArr = cleanTime(st.arrival_time);

				// Si c'est un arrêt ajouté, utiliser les horaires de la disruption s'ils sont disponibles
				let baseArrival = navArr;
				let baseDeparture = navDep;
				if (isInAddedList && addedStopData) {
					baseArrival = cleanTime(addedStopData.base_arrival_time) ?? navArr;
					baseDeparture = cleanTime(addedStopData.base_departure_time) ?? navDep;
				}

				if (siriCall) {
					const aimedDep = isoToParisHHMMSS(siriCall.AimedDepartureTime) ?? baseDeparture;
					const aimedArr = isoToParisHHMMSS(siriCall.AimedArrivalTime) ?? baseArrival;
					const expDep = isoToParisHHMMSS(siriCall.ExpectedDepartureTime) ?? aimedDep;
					const expArr = isoToParisHHMMSS(siriCall.ExpectedArrivalTime) ?? aimedArr;
					const platform =
						siriCall.DeparturePlatformName?.value ||
						siriCall.ArrivalPlatformName?.value ||
						'-';
					const isCancelled =
						(siriCall.DepartureStatus || '').toLowerCase() === 'cancelled' ||
						(siriCall.ArrivalStatus || '').toLowerCase() === 'cancelled';
					const proximity = siriCall.ArrivalProximityText?.value || undefined;
					const aimedIsoTime = siriCall.AimedDepartureTime || siriCall.AimedArrivalTime;
					const expectedIsoTime = siriCall.ExpectedDepartureTime || siriCall.ExpectedArrivalTime;
					const delayMinutes = calculateDelayMinutes(aimedIsoTime, expectedIsoTime);

					return {
						name: st.stop_point?.name || 'Inconnu',
						aimedArrivalTime: aimedArr,
						aimedDepartureTime: aimedDep,
						expectedArrivalTime: expArr,
						expectedDepartureTime: expDep,
						status: isCancelled || isDeletedOnly ? 'cancelled' : (isSkipped ? 'skipped' : 'active'),
						platform,
						realtime: true,
						proximity,
						delayMinutes,
						isAdded: isAddedOnly
					};
				}

				// Gare passée ou non présente dans le flux temps réel SIRI
				return {
					name: st.stop_point?.name || 'Inconnu',
					aimedArrivalTime: baseArrival,
					aimedDepartureTime: baseDeparture,
					expectedArrivalTime: null,
					expectedDepartureTime: null,
					status: isDeletedOnly ? 'cancelled' : (isSkipped ? 'skipped' : 'active'),
					platform: '-',
					realtime: false,
					isAdded: isAddedOnly
				};
			})
			// Ne garder que les arrêts réellement desservis
			.filter((stop) => stop.status !== 'skipped');

		// Les arrêts sont déjà dans l'ordre chronologique du parcours (y compris les arrêts ajoutés),
		// même quand le trajet passe minuit. Pas besoin de trier.

		return json({
			name: matchingSiriJourney?.DatedVehicleJourneyRef?.value || navitiaJourney.name || '',
			hasDeletedStop,
			hasAddedStop,
			stops
		}, 200, 120);
	} catch (error) {
		return json({ error: 'Erreur serveur' }, 500);
	}
};
