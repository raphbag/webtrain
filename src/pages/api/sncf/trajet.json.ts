import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import {
	analyzeJourneyDisruptions,
	buildSncfAuthHeaders,
	calculateDelayMinutes,
	cleanNavitiaStationLabel,
	createJourneyBlockMatcher,
	extractStopPointUic,
	extractTrainNumberFromJourneyId,
	fetchSncfNavitia,
	formatSncfCommercialMode,
	getStopIdentifiers,
	isoToParisHHMMSS,
	navitiaTimeToHHMMSS,
	streamSiriJourneys,
	type JourneyDisruptionAnalysis,
	type SiriParsedCall,
	type SiriParsedJourney
} from '../../../lib/sncf';

export const prerender = false;

interface TripStop {
	name: string;
	aimedArrivalTime: string | null;
	aimedDepartureTime: string | null;
	expectedArrivalTime: string | null;
	expectedDepartureTime: string | null;
	status: 'active' | 'cancelled';
	platform: string;
	realtime: boolean;
	passed: boolean;
	proximity?: string;
	delayMinutes: number | null;
	isAdded: boolean;
}

function json(body: unknown, status = 200, cacheControl = 'public, s-maxage=25, stale-while-revalidate=30'): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl }
	});
}

/** Écart en minutes entre deux HHMMSS (gère le passage de minuit). */
function hhmmssDiffMinutes(aimed: string | null, expected: string | null): number | null {
	if (!aimed || !expected) return null;
	const toMin = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(2, 4));
	let diff = toMin(expected) - toMin(aimed);
	if (diff < -720) diff += 1440;
	if (diff > 720) diff -= 1440;
	return diff;
}

function journeyDistanceMs(journey: SiriParsedJourney, nowMs: number): number {
	let best = Number.POSITIVE_INFINITY;
	for (const call of journey.calls) {
		const iso =
			call.expectedDepartureTime || call.aimedDepartureTime || call.expectedArrivalTime || call.aimedArrivalTime;
		const ts = iso ? Date.parse(iso) : Number.NaN;
		if (!Number.isNaN(ts)) best = Math.min(best, Math.abs(ts - nowMs));
	}
	return best;
}

function pickSiriJourney(
	journeys: SiriParsedJourney[],
	journeyRef: string | null,
	trainNumber: string | null,
	navitiaUics: Set<string>,
	nowMs: number
): SiriParsedJourney | null {
	const candidates = journeys.filter(
		(j) =>
			(journeyRef && j.datedVehicleJourneyRef && j.datedVehicleJourneyRef.includes(journeyRef)) ||
			(trainNumber && j.trainNumber === trainNumber)
	);
	if (candidates.length === 0) return null;

	const exactRef = candidates.filter(
		(j) => journeyRef && j.datedVehicleJourneyRef && j.datedVehicleJourneyRef.includes(journeyRef)
	);
	let pool = exactRef.length > 0 ? exactRef : candidates;

	if (navitiaUics.size > 0) {
		const overlapping = pool.filter(
			(j) => j.calls.filter((c) => c.uic && navitiaUics.has(c.uic)).length >= 2
		);
		if (overlapping.length > 0) pool = overlapping;
	}
	return pool.sort((a, b) => journeyDistanceMs(a, nowMs) - journeyDistanceMs(b, nowMs))[0];
}

function stopFromSiriCall(call: SiriParsedCall, isAdded: boolean): TripStop {
	const aimedDep = isoToParisHHMMSS(call.aimedDepartureTime);
	const aimedArr = isoToParisHHMMSS(call.aimedArrivalTime);
	const expDep = isoToParisHHMMSS(call.expectedDepartureTime) ?? aimedDep;
	const expArr = isoToParisHHMMSS(call.expectedArrivalTime) ?? aimedArr;
	const aimedIso = call.aimedDepartureTime || call.aimedArrivalTime;
	const expectedIso = call.expectedDepartureTime || call.expectedArrivalTime;
	return {
		name: cleanNavitiaStationLabel(call.stopPointName) || 'Inconnu',
		aimedArrivalTime: aimedArr ?? aimedDep,
		aimedDepartureTime: aimedDep ?? aimedArr,
		expectedArrivalTime: expArr ?? expDep,
		expectedDepartureTime: expDep ?? expArr,
		status: call.isCancelled ? 'cancelled' : 'active',
		platform: call.departurePlatform || call.arrivalPlatform || '-',
		realtime: true,
		passed: call.callType === 'recorded' && !call.vehicleAtStop,
		proximity: call.vehicleAtStop ? 'À quai' : undefined,
		delayMinutes: calculateDelayMinutes(aimedIso, expectedIso),
		isAdded: isAdded || call.isExtraCall
	};
}

function buildStopsFromNavitia(
	stopTimes: any[],
	analysis: JourneyDisruptionAnalysis,
	siriJourney: SiriParsedJourney | null
): TripStop[] {
	const siriByUic = new Map<string, SiriParsedCall>();
	for (const call of siriJourney?.calls ?? []) {
		if (call.uic && !siriByUic.has(call.uic)) siriByUic.set(call.uic, call);
	}

	const addedIdentifiers = new Set<string>();
	const addedByIdentifier = new Map<string, any>();
	for (const added of analysis.addedStops) {
		for (const id of getStopIdentifiers(added.stop_point)) {
			addedIdentifiers.add(id);
			addedByIdentifier.set(id, added);
		}
	}
	const amendedByIdentifier = new Map<string, any>();
	for (const stop of analysis.modifiedStops) {
		for (const id of getStopIdentifiers(stop.stop_point)) amendedByIdentifier.set(id, stop);
	}

	const stops: TripStop[] = [];
	for (const st of stopTimes) {
		const pickup = st.pickup_allowed !== false;
		const dropOff = st.drop_off_allowed !== false;
		if (st.skipped_stop === true || (!pickup && !dropOff)) continue;

		const identifiers = getStopIdentifiers(st.stop_point);
		const isDeleted = [...identifiers].some((id) => analysis.deletedStopIds.has(id));
		const isAdded = !isDeleted && [...identifiers].some((id) => addedIdentifiers.has(id));
		const uic = extractStopPointUic(st.stop_point);
		const siriCall = uic ? siriByUic.get(uic) : undefined;
		const name = cleanNavitiaStationLabel(st.stop_point?.name) || 'Inconnu';

		if (siriCall) {
			const stop = stopFromSiriCall(siriCall, isAdded);
			stop.name = name;
			if (isDeleted) stop.status = 'cancelled';
			stops.push(stop);
			continue;
		}

		const addedData = [...identifiers].map((id) => addedByIdentifier.get(id)).find(Boolean);
		const amended = [...identifiers].map((id) => amendedByIdentifier.get(id)).find(Boolean);
		const aimedArr = navitiaTimeToHHMMSS(addedData?.base_arrival_time) ?? navitiaTimeToHHMMSS(st.arrival_time);
		const aimedDep =
			navitiaTimeToHHMMSS(addedData?.base_departure_time) ?? navitiaTimeToHHMMSS(st.departure_time);
		const expArr = navitiaTimeToHHMMSS(amended?.amended_arrival_time);
		const expDep = navitiaTimeToHHMMSS(amended?.amended_departure_time);
		const delay = hhmmssDiffMinutes(aimedDep ?? aimedArr, expDep ?? expArr);

		stops.push({
			name,
			aimedArrivalTime: aimedArr ?? aimedDep,
			aimedDepartureTime: aimedDep ?? aimedArr,
			expectedArrivalTime: expArr ?? null,
			expectedDepartureTime: expDep ?? null,
			status: isDeleted ? 'cancelled' : 'active',
			platform: '-',
			realtime: false,
			passed: false,
			delayMinutes: delay,
			isAdded
		});
	}
	return stops;
}

export const GET: APIRoute = async ({ url }) => {
	try {
		const id = url.searchParams.get('id');
		const trainNumber = url.searchParams.get('trainNumber');
		const summaryOnly = url.searchParams.get('summary') === '1';

		if (!id && !trainNumber) {
			return json({ error: 'id ou trainNumber requis' }, 400, 'no-cache');
		}

		const headers = buildSncfAuthHeaders(env.SNCF_API_USERNAME, env.SNCF_API_PASSWORD);
		const isNavitiaId = Boolean(id && id.startsWith('vehicle_journey:'));

		const navitiaPromise = (async () => {
			if (!isNavitiaId || !headers || !id) return null;
			try {
				return await fetchSncfNavitia(
					`/vehicle_journeys/${encodeURIComponent(id)}?data_freshness=realtime`,
					headers,
					{ timeoutMs: 7000 }
				);
			} catch {
				return null;
			}
		})();

		const siriPromise = summaryOnly
			? Promise.resolve<SiriParsedJourney[]>([])
			: streamSiriJourneys(createJourneyBlockMatcher(isNavitiaId ? null : id, trainNumber), {
					timeoutMs: 6000,
					cacheTtl: 45
				});

		const [navitiaData, siriJourneys] = await Promise.all([navitiaPromise, siriPromise]);

		const journeys: any[] = Array.isArray(navitiaData?.vehicle_journeys) ? navitiaData.vehicle_journeys : [];
		const vehicleJourney =
			journeys.find((j) => typeof j?.id === 'string' && (j.id.includes(':RealTime:') || j.id.includes(':Adapted:'))) ??
			journeys[0] ??
			null;

		const disruptions: any[] = Array.isArray(navitiaData?.disruptions) ? navitiaData.disruptions : [];
		const linkedIds = new Set<string>(
			(Array.isArray(vehicleJourney?.links) ? vehicleJourney.links : [])
				.filter((l: any) => l?.type === 'disruption' && l?.id)
				.map((l: any) => String(l.id))
		);
		const analysis = analyzeJourneyDisruptions(
			disruptions,
			undefined,
			linkedIds.size > 0 ? linkedIds : undefined
		);

		if (summaryOnly) {
			return json(
				{ hasDeletedStop: analysis.hasDeletedStop, hasAddedStop: analysis.hasAddedStop },
				200,
				'public, s-maxage=90, stale-while-revalidate=180'
			);
		}

		const stopTimes: any[] = Array.isArray(vehicleJourney?.stop_times) ? vehicleJourney.stop_times : [];
		const navitiaUics = new Set<string>(
			stopTimes.map((st) => extractStopPointUic(st?.stop_point)).filter((u): u is string => Boolean(u))
		);
		const resolvedTrainNumber: string | null =
			trainNumber ||
			vehicleJourney?.headsigns?.[0] ||
			vehicleJourney?.headsign ||
			extractTrainNumberFromJourneyId(id) ||
			(/^\d{3,6}$/.test(String(vehicleJourney?.name || '')) ? vehicleJourney.name : null);

		const siriJourney = pickSiriJourney(
			siriJourneys,
			isNavitiaId ? null : id,
			resolvedTrainNumber,
			navitiaUics,
			Date.now()
		);

		let stops: TripStop[];
		let source: 'sncf-hybrid' | 'sncf-navitia' | 'sncf-siri-lite';
		if (stopTimes.length > 0) {
			stops = buildStopsFromNavitia(stopTimes, analysis, siriJourney);
			source = siriJourney ? 'sncf-hybrid' : 'sncf-navitia';
		} else if (siriJourney) {
			stops = siriJourney.calls.map((call) => stopFromSiriCall(call, false));
			source = 'sncf-siri-lite';
		} else {
			return json({ error: 'Trajet non trouvé' }, 404, 'no-cache');
		}

		const line = vehicleJourney?.journey_pattern?.route?.line;
		const navMode = formatSncfCommercialMode(
			line?.commercial_mode?.name,
			line?.network?.name,
			null,
			line?.name
		);
		const commercialMode =
			(navMode && navMode !== 'Train' ? navMode : siriJourney?.commercialMode || navMode) || null;

		return json({
			name: siriJourney?.datedVehicleJourneyRef || vehicleJourney?.name || resolvedTrainNumber || '',
			trainNumber: resolvedTrainNumber || siriJourney?.trainNumber || null,
			commercialMode,
			origin: stops[0]?.name || cleanNavitiaStationLabel(siriJourney?.originName) || null,
			destination:
				stops[stops.length - 1]?.name || cleanNavitiaStationLabel(siriJourney?.destinationName) || null,
			disruptionReason: analysis.reason,
			hasDeletedStop: analysis.hasDeletedStop || stops.some((s) => s.status === 'cancelled'),
			hasAddedStop: analysis.hasAddedStop || stops.some((s) => s.isAdded),
			source,
			stops
		});
	} catch {
		return json({ error: 'Erreur serveur' }, 500, 'no-cache');
	}
};
