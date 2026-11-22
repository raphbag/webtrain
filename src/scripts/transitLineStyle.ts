export type TransitCategory =
	| 'Métro'
	| 'RER'
	| 'Transilien'
	| 'Tram'
	| 'Grandes lignes'
	| 'Autre';

export type MapVisualMode = 'terrain' | 'satellite';

export interface RenderSettings {
	parallelOffset: boolean;
	zoomLod: boolean;
}

export interface LineBounds {
	north: number;
	south: number;
	east: number;
	west: number;
}

export interface RawLineSegmentInput {
	id: string;
	routeId: string;
	routeName: string;
	routeType: TransitCategory;
	routeColorHex: string;
	path: [number, number][];
	isSncf: boolean;
	properties: Record<string, any>;
}

export interface LineSegmentDatum extends RawLineSegmentInput {
	baseRgb: [number, number, number];
	enhancedRgb: [number, number, number];
	glowRgb: [number, number, number];
	categoryRank: number;
	corridorPeers: string[];
	dirSign: 1 | -1;
}

export interface ModeStyleOptions {
	zoomLod: boolean;
	fewLinesVisible: boolean;
	hasActiveFocus: boolean;
	isFocused: boolean;
}

export interface ModeVisualStyle {
	coreWidthPx: number;
	coreAlpha: number;
	glowWidthPx: number;
	rimWidthPx: number;
}

export const CATEGORY_PRIORITY: Record<TransitCategory, number> = {
	'Grandes lignes': 0,
	'Autre': 1,
	'Transilien': 2,
	'Tram': 3,
	'RER': 4,
	'Métro': 5
};

const ZOOM_STOPS = [6, 9, 11, 13, 15, 17] as const;

const WIDTH_STOPS: Record<TransitCategory, readonly number[]> = {
	'Grandes lignes': [2.0, 2.2, 2.3, 2.5, 3.1, 3.8],
	'RER': [2.3, 3.3, 4.3, 5.2, 6.2, 7.6],
	'Transilien': [1.7, 2.5, 3.2, 3.8, 4.6, 5.8],
	'Métro': [1.1, 1.8, 3.0, 4.1, 5.0, 6.4],
	'Tram': [0.9, 1.4, 2.3, 3.1, 4.0, 5.1],
	'Autre': [1.2, 1.8, 2.5, 3.2, 4.0, 5.0]
};

const BASE_LINE_ALPHA = 150;
const DIMMED_LINE_ALPHA = 54;
const FOCUSED_LINE_ALPHA = 255;

const DEFAULT_RGB: [number, number, number] = [59, 130, 246];
const MAX_CORRIDOR_PEERS = 6;
const MAX_EDGE_STEP_DEG = 0.0012;
const LAT_GRID_SCALE = 2400;
const LNG_GRID_SCALE = 1600;
const BEARING_COS_LAT = 0.66;

/**
 * Parse a #RRGGBB, RRGGBB, or #RGB hex string into an [r, g, b] tuple.
 */
export function hexToRgb(hex: string): [number, number, number] {
	if (!hex || typeof hex !== 'string') {
		return [...DEFAULT_RGB];
	}
	const cleaned = hex.trim().replace(/^#/, '');
	if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
		return [
			parseInt(cleaned.slice(0, 2), 16),
			parseInt(cleaned.slice(2, 4), 16),
			parseInt(cleaned.slice(4, 6), 16)
		];
	}
	if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
		return [
			parseInt(cleaned[0] + cleaned[0], 16),
			parseInt(cleaned[1] + cleaned[1], 16),
			parseInt(cleaned[2] + cleaned[2], 16)
		];
	}
	return [...DEFAULT_RGB];
}

export function rgbToHsl(rgb: [number, number, number]): [number, number, number] {
	const r = rgb[0] / 255;
	const g = rgb[1] / 255;
	const b = rgb[2] / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;

	if (max === min) {
		return [0, 0, l];
	}

	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h = 0;

	if (max === r) {
		h = (g - b) / d + (g < b ? 6 : 0);
	} else if (max === g) {
		h = (b - r) / d + 2;
	} else {
		h = (r - g) / d + 4;
	}

	return [h / 6, s, l];
}

function hueToRgbChannel(p: number, q: number, t: number): number {
	let wrapped = t;
	if (wrapped < 0) wrapped += 1;
	if (wrapped > 1) wrapped -= 1;
	if (wrapped < 1 / 6) return p + (q - p) * 6 * wrapped;
	if (wrapped < 1 / 2) return q;
	if (wrapped < 2 / 3) return p + (q - p) * (2 / 3 - wrapped) * 6;
	return p;
}

export function hslToRgb(hsl: [number, number, number]): [number, number, number] {
	const [h, s, l] = hsl;
	if (s <= 0) {
		const gray = Math.round(l * 255);
		return [gray, gray, gray];
	}
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [
		Math.round(hueToRgbChannel(p, q, h + 1 / 3) * 255),
		Math.round(hueToRgbChannel(p, q, h) * 255),
		Math.round(hueToRgbChannel(p, q, h - 1 / 3) * 255)
	];
}

export function relativeLuminance(rgb: [number, number, number]): number {
	const toLinear = (channel: number) => {
		const v = channel / 255;
		return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

/**
 * Lift dark transit colors (e.g. Metro 14, Metro 11, SNCF blue) so they stay
 * legible against dark vector maps and satellite imagery without washing out vivid colors.
 */
export function enhanceColorForDarkMap(
	rgb: [number, number, number],
	category: TransitCategory
): [number, number, number] {
	const [h, s, l] = rgbToHsl(rgb);
	const lum = relativeLuminance(rgb);

	if (l >= 0.44 && lum >= 0.16) {
		return [...rgb];
	}

	const darknessBoost = Math.max(0, 0.44 - l) * 0.24;
	const lumBoost = lum < 0.16 ? 0.06 : 0;
	const categoryBoost = category === 'Grandes lignes' ? 0.02 : 0;
	const targetL = Math.min(0.56, Math.max(0.48, 0.48 + darknessBoost + lumBoost + categoryBoost));
	const targetS = Math.min(0.92, s > 0.05 ? Math.max(s, 0.55) : s);

	return hslToRgb([h, targetS, targetL]);
}

/**
 * Brighten an RGB color toward white for focus halos.
 */
export function brightenRgb(rgb: [number, number, number], factor = 0.45): [number, number, number] {
	const clamped = Math.min(1, Math.max(0, factor));
	return [
		Math.min(255, Math.round(rgb[0] + (255 - rgb[0]) * clamped)),
		Math.min(255, Math.round(rgb[1] + (255 - rgb[1]) * clamped)),
		Math.min(255, Math.round(rgb[2] + (255 - rgb[2]) * clamped))
	];
}

interface SampleCell {
	cellLat: number;
	cellLng: number;
	bin: number;
}

function sampleSegmentCells(path: [number, number][]): SampleCell[] {
	const samples: SampleCell[] = [];
	for (let i = 0; i < path.length - 1; i++) {
		const [lng0, lat0] = path[i];
		const [lng1, lat1] = path[i + 1];
		const dLng = lng1 - lng0;
		const dLat = lat1 - lat0;
		const edgeLen = Math.hypot(dLng, dLat);
		if (edgeLen < 1e-7) continue;

		const rawAngleDeg = (Math.atan2(dLat, dLng * BEARING_COS_LAT) * 180) / Math.PI;
		const undirectedDeg = ((rawAngleDeg % 180) + 180) % 180;
		const bin = Math.floor(undirectedDeg / 22.5) % 8;

		const steps = Math.max(1, Math.ceil(edgeLen / MAX_EDGE_STEP_DEG));
		for (let k = 0; k < steps; k++) {
			const t = (k + 0.5) / steps;
			const midLng = lng0 + dLng * t;
			const midLat = lat0 + dLat * t;
			samples.push({
				cellLat: Math.round(midLat * LAT_GRID_SCALE),
				cellLng: Math.round(midLng * LNG_GRID_SCALE),
				bin
			});
		}
	}
	return samples;
}

function computeCanonicalDirectionSign(path: [number, number][]): 1 | -1 {
	const first = path[0];
	const last = path[path.length - 1];
	let dx = last[0] - first[0];
	let dy = last[1] - first[1];

	if (Math.hypot(dx, dy) < 1e-6) {
		let bestLen = 0;
		for (let i = 0; i < path.length - 1; i++) {
			const edgeDx = path[i + 1][0] - path[i][0];
			const edgeDy = path[i + 1][1] - path[i][1];
			const len = Math.hypot(edgeDx, edgeDy);
			if (len > bestLen) {
				bestLen = len;
				dx = edgeDx;
				dy = edgeDy;
			}
		}
	}

	return dx > 1e-7 || (Math.abs(dx) <= 1e-7 && dy >= 0) ? 1 : -1;
}

/**
 * Detect IDFM rail segments sharing parallel tracks using spatial + directional bearing bins
 * so perpendicular crossings never trigger offsets while shared corridors separate cleanly.
 */
export function computeCorridorAnalysis(segments: LineSegmentDatum[]): void {
	const buckets = new Map<string, Set<string>>();
	const routeCategory = new Map<string, TransitCategory>();
	const segmentSamples = new Map<string, SampleCell[]>();

	for (const seg of segments) {
		routeCategory.set(seg.routeId, seg.routeType);
		if (seg.isSncf || seg.path.length < 2) {
			seg.corridorPeers = [seg.routeId];
			seg.dirSign = 1;
			continue;
		}

		seg.dirSign = computeCanonicalDirectionSign(seg.path);
		const samples = sampleSegmentCells(seg.path);
		segmentSamples.set(seg.id, samples);

		for (const sample of samples) {
			const key = `${sample.cellLat}:${sample.cellLng}:${sample.bin}`;
			let routeSet = buckets.get(key);
			if (!routeSet) {
				routeSet = new Set<string>();
				buckets.set(key, routeSet);
			}
			routeSet.add(seg.routeId);
		}
	}

	for (const seg of segments) {
		if (seg.isSncf || seg.path.length < 2) continue;

		const samples = segmentSamples.get(seg.id) || [];
		if (samples.length === 0) {
			seg.corridorPeers = [seg.routeId];
			continue;
		}

		const peerCounts = new Map<string, number>();
		for (const sample of samples) {
			const matchedAtSample = new Set<string>();
			for (let offset = -1; offset <= 1; offset++) {
				const b = (sample.bin + offset + 8) % 8;
				const key = `${sample.cellLat}:${sample.cellLng}:${b}`;
				const routes = buckets.get(key);
				if (!routes) continue;
				for (const peerId of routes) {
					if (peerId !== seg.routeId) {
						matchedAtSample.add(peerId);
					}
				}
			}
			for (const peerId of matchedAtSample) {
				peerCounts.set(peerId, (peerCounts.get(peerId) || 0) + 1);
			}
		}

		const qualifyingPeers = Array.from(peerCounts.entries())
			.filter(([, count]) => count >= 2 || count / samples.length >= 0.3)
			.sort((a, b) => b[1] - a[1])
			.slice(0, MAX_CORRIDOR_PEERS)
			.map(([peerId]) => peerId);

		if (qualifyingPeers.length === 0) {
			seg.corridorPeers = [seg.routeId];
			continue;
		}

		const allPeers = [seg.routeId, ...qualifyingPeers];
		allPeers.sort((a, b) => {
			const rankA = CATEGORY_PRIORITY[routeCategory.get(a) ?? 'Autre'];
			const rankB = CATEGORY_PRIORITY[routeCategory.get(b) ?? 'Autre'];
			if (rankA !== rankB) return rankA - rankB;
			return a.localeCompare(b);
		});
		seg.corridorPeers = allPeers;
	}
}

/**
 * Compute pixel-space sideways offset for a segment among currently visible corridor peers.
 * Automatically re-centers a route when overlapping peers are hidden.
 */
export function getSegmentParallelOffsetPx(
	segment: LineSegmentDatum,
	visibleRouteIds: Set<string>,
	zoom: number,
	laneSpacingPx = 3.2,
	parallelEnabled = true
): number {
	if (!parallelEnabled || segment.isSncf || segment.corridorPeers.length <= 1 || zoom < 11.2) {
		return 0;
	}

	const activePeers = segment.corridorPeers.filter((id) => visibleRouteIds.has(id));
	if (activePeers.length <= 1) {
		return 0;
	}

	const idx = activePeers.indexOf(segment.routeId);
	if (idx === -1) {
		return 0;
	}

	const rawSlot = idx - (activePeers.length - 1) / 2;
	const clampedSlot = Math.max(-2.5, Math.min(2.5, rawSlot));
	const t = Math.min(1, Math.max(0, (zoom - 11.2) / (13.5 - 11.2)));
	const ramp = t * t * (3 - 2 * t);

	return clampedSlot * segment.dirSign * laneSpacingPx * ramp;
}

function interpolateStops(zoom: number, values: readonly number[]): number {
	if (zoom <= ZOOM_STOPS[0]) return values[0];
	const lastIdx = ZOOM_STOPS.length - 1;
	if (zoom >= ZOOM_STOPS[lastIdx]) return values[lastIdx];

	for (let i = 0; i < lastIdx; i++) {
		const z0 = ZOOM_STOPS[i];
		const z1 = ZOOM_STOPS[i + 1];
		if (zoom >= z0 && zoom <= z1) {
			const t = (zoom - z0) / (z1 - z0);
			return values[i] + (values[i + 1] - values[i]) * t;
		}
	}
	return values[lastIdx];
}

/**
 * Compute progressive zoom-aware width, opacity, and focus highlight styling per transit mode.
 */
export function getModeVisualStyle(
	category: TransitCategory,
	zoom: number,
	opts: ModeStyleOptions
): ModeVisualStyle {
	let coreWidthPx = interpolateStops(zoom, WIDTH_STOPS[category]);
	let coreAlpha = BASE_LINE_ALPHA;

	let glowWidthPx = coreWidthPx + 11;
	let rimWidthPx = coreWidthPx + 3.6;

	if (opts.hasActiveFocus && !opts.isFocused) {
		coreAlpha = DIMMED_LINE_ALPHA;
	} else if (opts.isFocused) {
		coreWidthPx = Math.max(coreWidthPx * 1.32, coreWidthPx + 1.6);
		coreAlpha = FOCUSED_LINE_ALPHA;
		glowWidthPx = coreWidthPx + 11;
		rimWidthPx = coreWidthPx + 3.6;
	}

	return {
		coreWidthPx,
		coreAlpha,
		glowWidthPx,
		rimWidthPx
	};
}
