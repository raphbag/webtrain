import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { PathLayer } from '@deck.gl/layers';
import {
	DataFilterExtension,
	PathStyleExtension,
	type DataFilterExtensionProps,
	type PathStyleExtensionProps
} from '@deck.gl/extensions';
import type { PickingInfo, Layer } from '@deck.gl/core';
import {
	CATEGORY_PRIORITY,
	brightenRgb,
	computeCorridorAnalysis,
	enhanceColorForDarkMap,
	getModeVisualStyle,
	getSegmentParallelOffsetPx,
	hexToRgb,
	type LineSegmentDatum,
	type RawLineSegmentInput,
	type RenderSettings,
	type TransitCategory
} from './transitLineStyle';

export type {
	LineBounds,
	LineSegmentDatum,
	RawLineSegmentInput,
	RenderSettings,
	TransitCategory
} from './transitLineStyle';

export interface LineMeta {
	routeId: string;
	routeName: string;
	routeType: TransitCategory;
	routeColor: string;
	imageUrl?: string;
	stopCount?: number;
}

export interface TransitLineRendererOptions {
	map: google.maps.Map;
	onLineClick?: (routeId: string, coordinate: [number, number]) => void;
	onClearSelection?: () => void;
}

type FilteredPathProps = DataFilterExtensionProps<LineSegmentDatum>;
type OffsetPathProps = PathStyleExtensionProps<LineSegmentDatum>;
type FilteredOffsetPathProps = FilteredPathProps & OffsetPathProps;

const DATA_FILTER_EXT = new DataFilterExtension({ filterSize: 1 });
const PATH_OFFSET_EXT = new PathStyleExtension({ offset: true });

const SHARED_GL_PARAMETERS = {
	depthCompare: 'always' as const,
	depthWriteEnabled: false
};

const DOM_OVERLAY_SELECTOR =
	'gmp-advanced-marker, .gm-style-iw, #filterPanel, header, #toast-container, button, input, a';

const FEW_LINES_THRESHOLD = 4;
const LANE_SPACING_PX = 3.2;

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function getDomEventTarget(event: any): Element | null {
	const target = event?.srcEvent?.domEvent?.target ?? event?.srcEvent?.target ?? event?.target;
	return target instanceof Element ? target : null;
}

function getPointerScreenCoords(
	info: PickingInfo,
	event: any,
	mapContainer: HTMLElement | null
): { x: number; y: number } | null {
	const domEvent = event?.srcEvent?.domEvent ?? event?.srcEvent;
	if (domEvent && typeof domEvent.clientX === 'number' && typeof domEvent.clientY === 'number') {
		return { x: domEvent.clientX, y: domEvent.clientY };
	}
	if (mapContainer && typeof info.x === 'number' && typeof info.y === 'number') {
		const rect = mapContainer.getBoundingClientRect();
		return { x: rect.left + info.x, y: rect.top + info.y };
	}
	return null;
}

/**
 * WebGL/GPU transit line renderer powered by deck.gl GoogleMapsOverlay.
 * Renders casing, enhanced colors, parallel shared-corridor separation, zoom LOD,
 * mode-specific accents, and smooth 60fps hover/focus highlights.
 */
export class TransitLineRenderer {
	private map: google.maps.Map;
	private overlay: GoogleMapsOverlay;
	private onLineClick?: (routeId: string, coordinate: [number, number]) => void;
	private onClearSelection?: () => void;

	private sncfSegments: LineSegmentDatum[] = [];
	private idfmSegments: LineSegmentDatum[] = [];
	private segmentsByRoute = new Map<string, LineSegmentDatum[]>();
	private lineMetaById = new Map<string, LineMeta>();
	private visibleRouteIds = new Set<string>();

	private visibilityVersion = 0;
	private zoomQuantized: number;
	private hoveredRouteId: string | null = null;
	private selectedRouteId: string | null = null;
	private settings: RenderSettings = {
		parallelOffset: true,
		zoomLod: true
	};

	private tooltipEl: HTMLDivElement;
	private tooltipLineKey = '';
	private tooltipVisible = false;
	private pointerOverOverlay = false;

	private lastDeckClickAt = 0;
	private lastMarkerClickAt = 0;
	private zoomRafId: number | null = null;
	private clearClickTimeoutId: number | null = null;
	private destroyed = false;

	private mapListeners: google.maps.MapsEventListener[] = [];
	private keydownHandler: (e: KeyboardEvent) => void;
	private mapMouseOutHandler: () => void;

	constructor(options: TransitLineRendererOptions) {
		this.map = options.map;
		this.onLineClick = options.onLineClick;
		this.onClearSelection = options.onClearSelection;

		const initialZoom = this.map.getZoom() ?? 13;
		this.zoomQuantized = Math.round(initialZoom * 4) / 4;

		this.tooltipEl = this.createTooltipElement();

		this.overlay = new GoogleMapsOverlay({
			interleaved: true,
			pickingRadius: 7,
			layers: [],
			onHover: (info, event) => this.handleOverlayHover(info, event),
			onClick: (info, event) => this.handleOverlayClick(info, event)
		});
		this.overlay.setMap(this.map);

		this.mapListeners.push(
			this.map.addListener('zoom_changed', () => this.scheduleZoomUpdate()),
			this.map.addListener('click', () => this.handleMapClick())
		);

		this.keydownHandler = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && this.selectedRouteId !== null) {
				this.selectedRouteId = null;
				this.renderLayers();
				this.onClearSelection?.();
			}
		};
		document.addEventListener('keydown', this.keydownHandler);

		this.mapMouseOutHandler = () => {
			if (this.hoveredRouteId !== null) {
				this.setHoveredLine(null);
			}
		};
		this.map.getDiv().addEventListener('mouseleave', this.mapMouseOutHandler);
	}

	private createTooltipElement(): HTMLDivElement {
		const existing = document.getElementById('deck-line-tooltip');
		if (existing) existing.remove();

		const el = document.createElement('div');
		el.id = 'deck-line-tooltip';
		el.className =
			'fixed z-50 pointer-events-none hidden rounded-xl bg-slate-900/90 backdrop-blur-md border border-white/20 px-3 py-2 text-white shadow-2xl transition-opacity duration-150 max-w-[260px]';
		document.body.appendChild(el);
		return el;
	}

	private isEventOverDomOverlay(event: any): boolean {
		const target = getDomEventTarget(event);
		return Boolean(target && target.closest(DOM_OVERLAY_SELECTOR));
	}

	private scheduleZoomUpdate(): void {
		if (this.zoomRafId !== null) return;
		this.zoomRafId = requestAnimationFrame(() => {
			this.zoomRafId = null;
			if (this.destroyed) return;
			const rawZoom = this.map.getZoom() ?? 13;
			const nextQuantized = Math.round(rawZoom * 4) / 4;
			if (nextQuantized !== this.zoomQuantized) {
				this.zoomQuantized = nextQuantized;
				this.renderLayers();
			}
		});
	}

	private handleMapClick(): void {
		if (this.clearClickTimeoutId !== null) {
			clearTimeout(this.clearClickTimeoutId);
		}
		this.clearClickTimeoutId = window.setTimeout(() => {
			this.clearClickTimeoutId = null;
			if (this.destroyed) return;
			const now = performance.now();
			if (now - this.lastDeckClickAt <= 120 || now - this.lastMarkerClickAt <= 180) {
				return;
			}
			if (this.selectedRouteId !== null) {
				this.selectedRouteId = null;
				this.renderLayers();
				this.onClearSelection?.();
			}
		}, 0);
	}

	private handleOverlayHover(info: PickingInfo<LineSegmentDatum>, event: any): void {
		if (this.destroyed) return;
		if (this.isEventOverDomOverlay(event) || performance.now() - this.lastMarkerClickAt < 180) {
			if (this.hoveredRouteId !== null) {
				this.setHoveredLine(null);
			}
			return;
		}

		const picked = info.object;
		if (picked && this.visibleRouteIds.has(picked.routeId)) {
			const coords = getPointerScreenCoords(info, event, this.map.getDiv());
			this.setHoveredLine(picked.routeId, coords ?? undefined);
		} else if (this.hoveredRouteId !== null) {
			this.setHoveredLine(null);
		}
	}

	private handleOverlayClick(info: PickingInfo<LineSegmentDatum>, event: any): void {
		if (this.destroyed) return;
		if (this.isEventOverDomOverlay(event) || performance.now() - this.lastMarkerClickAt < 180) {
			return;
		}

		const picked = info.object;
		if (!picked || !this.visibleRouteIds.has(picked.routeId)) {
			return;
		}

		this.lastDeckClickAt = performance.now();
		const coord: [number, number] =
			info.coordinate && info.coordinate.length >= 2
				? [info.coordinate[0], info.coordinate[1]]
				: picked.path[Math.floor(picked.path.length / 2)];
		this.onLineClick?.(picked.routeId, coord);
	}

	private updateTooltip(routeId: string | null, pointerPos?: { x: number; y: number }): void {
		if (!routeId || !pointerPos) {
			if (this.tooltipVisible) {
				this.tooltipEl.classList.add('hidden');
				this.tooltipVisible = false;
			}
			return;
		}

		const meta = this.lineMetaById.get(routeId);
		if (!meta) {
			this.tooltipEl.classList.add('hidden');
			this.tooltipVisible = false;
			return;
		}

		const isSelected = this.selectedRouteId === routeId;
		const contentKey = `${routeId}|${meta.imageUrl || ''}|${isSelected ? '1' : '0'}`;
		if (contentKey !== this.tooltipLineKey) {
			this.tooltipLineKey = contentKey;
			const safeName = escapeHtml(meta.routeName);
			const safeType = escapeHtml(meta.routeType);
			const safeColor = escapeHtml(meta.routeColor || '#3B82F6');
			const visual = meta.imageUrl
				? `<img src="${escapeHtml(meta.imageUrl)}" alt="${safeName}" class="w-6 h-6 object-contain shrink-0 rounded bg-white/10 p-0.5" onerror="this.style.display='none'; this.nextElementSibling.style.display='block';" /><span class="hidden w-4 h-4 rounded shrink-0 border border-white/40" style="background-color:${safeColor};"></span>`
				: `<span class="w-4 h-4 rounded shrink-0 border border-white/40" style="background-color:${safeColor};"></span>`;
			const hint = isSelected ? 'Ligne sélectionnée' : 'Cliquer pour les détails';

			this.tooltipEl.innerHTML = `
				<div class="flex items-center gap-2.5">
					${visual}
					<div class="min-w-0">
						<div class="flex items-center gap-1.5">
							<span class="text-xs font-bold text-white truncate">${safeName}</span>
							<span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/15 text-white/90 shrink-0">${safeType}</span>
						</div>
						<div class="text-[10px] text-white/65 mt-0.5">${hint}</div>
					</div>
				</div>
			`;
		}

		if (!this.tooltipVisible) {
			this.tooltipEl.classList.remove('hidden');
			this.tooltipVisible = true;
		}

		const padding = 12;
		const width = this.tooltipEl.offsetWidth || 180;
		const height = this.tooltipEl.offsetHeight || 52;
		let left = pointerPos.x + 14;
		let top = pointerPos.y - 14;

		if (left + width + padding > window.innerWidth) {
			left = Math.max(padding, pointerPos.x - width - 14);
		}
		if (top + height + padding > window.innerHeight) {
			top = Math.max(padding, window.innerHeight - height - padding);
		}
		if (top < padding) {
			top = padding;
		}

		this.tooltipEl.style.left = `${Math.round(left)}px`;
		this.tooltipEl.style.top = `${Math.round(top)}px`;
	}

	private get activeFocusRouteId(): string | null {
		const candidate = this.hoveredRouteId ?? this.selectedRouteId;
		if (candidate && this.visibleRouteIds.has(candidate)) {
			return candidate;
		}
		return null;
	}

	/**
	 * Load line metadata and normalized geometry segments, run parallel corridor analysis,
	 * and render the WebGL layer stack.
	 */
	public setData(
		linesMap: Record<string, any>,
		rawSegments: RawLineSegmentInput[]
	): void {
		if (this.destroyed) return;

		this.lineMetaById.clear();
		this.visibleRouteIds.clear();
		this.segmentsByRoute.clear();

		for (const [routeId, line] of Object.entries(linesMap || {})) {
			const routeType = (line.routeType || 'Autre') as TransitCategory;
			this.lineMetaById.set(routeId, {
				routeId,
				routeName: line.routeName || 'Ligne',
				routeType,
				routeColor: line.routeColor || '#3B82F6',
				imageUrl: line.imageUrl,
				stopCount: line.stops?.length
			});
			if (line.visible !== false) {
				this.visibleRouteIds.add(routeId);
			}
		}

		const sncf: LineSegmentDatum[] = [];
		const idfm: LineSegmentDatum[] = [];

		for (const raw of rawSegments) {
			if (!raw.path || raw.path.length < 2) continue;
			const baseRgb = hexToRgb(raw.routeColorHex);
			const enhancedRgb = enhanceColorForDarkMap(baseRgb, raw.routeType);
			const glowRgb = brightenRgb(enhancedRgb, 0.5);
			const categoryRank = CATEGORY_PRIORITY[raw.routeType] ?? CATEGORY_PRIORITY.Autre;

			const datum: LineSegmentDatum = {
				...raw,
				baseRgb,
				enhancedRgb,
				glowRgb,
				categoryRank,
				corridorPeers: [raw.routeId],
				dirSign: 1
			};

			if (datum.isSncf) {
				sncf.push(datum);
			} else {
				idfm.push(datum);
			}

			let list = this.segmentsByRoute.get(datum.routeId);
			if (!list) {
				list = [];
				this.segmentsByRoute.set(datum.routeId, list);
			}
			list.push(datum);
		}

		computeCorridorAnalysis(idfm);

		idfm.sort((a, b) => {
			if (a.categoryRank !== b.categoryRank) {
				return a.categoryRank - b.categoryRank;
			}
			return a.routeId.localeCompare(b.routeId);
		});

		this.sncfSegments = sncf;
		this.idfmSegments = idfm;
		this.visibilityVersion++;
		this.renderLayers();
	}

	/**
	 * Update enriched metadata (e.g. pictogram URL, stop count) once stations finish loading.
	 */
	public updateLineMeta(routeId: string, partialMeta: Partial<LineMeta>): void {
		const existing = this.lineMetaById.get(routeId);
		if (!existing) return;
		Object.assign(existing, partialMeta);
		this.tooltipLineKey = '';
	}

	public setLineVisibility(routeId: string, visible: boolean): void {
		this.setMultipleLineVisibility([[routeId, visible]]);
	}

	/**
	 * Batch visibility updates into a single GPU filter upload.
	 */
	public setMultipleLineVisibility(updates: Array<[string, boolean]>): void {
		if (this.destroyed || updates.length === 0) return;

		let changed = false;
		for (const [routeId, visible] of updates) {
			if (visible) {
				if (!this.visibleRouteIds.has(routeId)) {
					this.visibleRouteIds.add(routeId);
					changed = true;
				}
			} else {
				if (this.visibleRouteIds.delete(routeId)) {
					changed = true;
				}
			}
		}

		if (!changed) return;

		if (this.hoveredRouteId && !this.visibleRouteIds.has(this.hoveredRouteId)) {
			this.hoveredRouteId = null;
			this.updateTooltip(null);
			if (this.pointerOverOverlay) {
				this.pointerOverOverlay = false;
				this.map.setOptions({ draggableCursor: null });
			}
		}
		if (this.selectedRouteId && !this.visibleRouteIds.has(this.selectedRouteId)) {
			this.selectedRouteId = null;
		}

		this.visibilityVersion++;
		this.renderLayers();
	}

	public setHoveredLine(routeId: string | null, pointerPos?: { x: number; y: number }): void {
		if (this.destroyed) return;
		const validId = routeId && this.visibleRouteIds.has(routeId) ? routeId : null;
		const prevId = this.hoveredRouteId;

		this.hoveredRouteId = validId;
		this.updateTooltip(validId, pointerPos);

		const wantsPointer = validId !== null && pointerPos !== undefined;
		if (wantsPointer !== this.pointerOverOverlay) {
			this.pointerOverOverlay = wantsPointer;
			this.map.setOptions({ draggableCursor: wantsPointer ? 'pointer' : null });
		}

		if (validId !== prevId) {
			this.renderLayers();
		}
	}

	public setSelectedLine(routeId: string | null): void {
		if (this.destroyed) return;
		const validId = routeId && this.visibleRouteIds.has(routeId) ? routeId : null;
		if (validId === this.selectedRouteId) return;
		this.selectedRouteId = validId;
		this.renderLayers();
	}

	public updateSettings(partial: Partial<RenderSettings>): void {
		if (this.destroyed) return;
		const next = { ...this.settings, ...partial };
		if (
			next.parallelOffset === this.settings.parallelOffset &&
			next.zoomLod === this.settings.zoomLod
		) {
			return;
		}
		this.settings = next;
		this.renderLayers();
	}

	public getSettings(): RenderSettings {
		return { ...this.settings };
	}

	public notifyMarkerClick(): void {
		this.lastMarkerClickAt = performance.now();
		this.updateTooltip(null);
	}

	private renderLayers(): void {
		if (this.destroyed) return;

		const zoom = this.zoomQuantized;
		const focusId = this.activeFocusRouteId;
		const hasActiveFocus = focusId !== null;
		const fewLinesVisible =
			this.visibleRouteIds.size > 0 && this.visibleRouteIds.size <= FEW_LINES_THRESHOLD;
		const { parallelOffset, zoomLod } = this.settings;

		const baseWidthTrigger = [zoom];
		const baseColorTrigger = [zoom, focusId ?? '', zoomLod, fewLinesVisible];
		const offsetTrigger = [this.visibilityVersion, zoom, parallelOffset];
		const focusTrigger = [zoom, focusId ?? '', zoomLod];
		const focusOffsetTrigger = [this.visibilityVersion, zoom, parallelOffset, focusId ?? ''];
		const filterTrigger = this.visibilityVersion;

		const getFilterValue = (d: LineSegmentDatum) => (this.visibleRouteIds.has(d.routeId) ? 1 : 0);

		const styleFor = (d: LineSegmentDatum, isFocused: boolean) =>
			getModeVisualStyle(d.routeType, zoom, {
				zoomLod,
				fewLinesVisible,
				hasActiveFocus,
				isFocused
			});

		const offsetForWidth = (d: LineSegmentDatum, widthPx: number) => {
			if (!parallelOffset || widthPx <= 0.01) return 0;
			const offsetPx = getSegmentParallelOffsetPx(
				d,
				this.visibleRouteIds,
				zoom,
				LANE_SPACING_PX,
				parallelOffset
			);
			return offsetPx !== 0 ? offsetPx / widthPx : 0;
		};

		const layers: Layer[] = [];

		// 1. SNCF National Network
		if (this.sncfSegments.length > 0) {
			layers.push(
				new PathLayer<LineSegmentDatum, FilteredPathProps>({
					id: 'transit-sncf-core',
					data: this.sncfSegments,
					getPath: (d) => d.path,
					getColor: (d) => {
						const s = styleFor(d, d.routeId === focusId);
						return [d.enhancedRgb[0], d.enhancedRgb[1], d.enhancedRgb[2], s.coreAlpha];
					},
					getWidth: (d) => styleFor(d, false).coreWidthPx,
					getFilterValue,
					filterRange: [0.5, 1.5],
					extensions: [DATA_FILTER_EXT],
					widthUnits: 'pixels',
					capRounded: true,
					jointRounded: true,
					antialiasing: true,
					pickable: true,
					parameters: SHARED_GL_PARAMETERS,
					transitions: { getColor: 180, getWidth: 180 },
					updateTriggers: {
						getColor: baseColorTrigger,
						getWidth: baseWidthTrigger,
						getFilterValue: filterTrigger
					}
				})
			);
		}

		// 2. IDFM Rail Network
		if (this.idfmSegments.length > 0) {
			layers.push(
				new PathLayer<LineSegmentDatum, FilteredOffsetPathProps>({
					id: 'transit-idfm-core',
					data: this.idfmSegments,
					getPath: (d) => d.path,
					getColor: (d) => {
						const s = styleFor(d, d.routeId === focusId);
						return [d.enhancedRgb[0], d.enhancedRgb[1], d.enhancedRgb[2], s.coreAlpha];
					},
					getWidth: (d) => styleFor(d, false).coreWidthPx,
					getOffset: (d) => offsetForWidth(d, styleFor(d, false).coreWidthPx),
					getFilterValue,
					filterRange: [0.5, 1.5],
					extensions: [DATA_FILTER_EXT, PATH_OFFSET_EXT],
					widthUnits: 'pixels',
					capRounded: true,
					jointRounded: true,
					antialiasing: true,
					pickable: true,
					parameters: SHARED_GL_PARAMETERS,
					transitions: { getColor: 180, getWidth: 180 },
					updateTriggers: {
						getColor: baseColorTrigger,
						getWidth: baseWidthTrigger,
						getOffset: offsetTrigger,
						getFilterValue: filterTrigger
					}
				})
			);
		}

		// 3. Focus highlight stack (Glow + Crisp Rim + Vivid Core)
		if (focusId) {
			const focusSegments = this.segmentsByRoute.get(focusId);
			if (focusSegments && focusSegments.length > 0) {
				layers.push(
					new PathLayer<LineSegmentDatum, OffsetPathProps>({
						id: 'transit-focus-glow',
						data: focusSegments,
						getPath: (d) => d.path,
						getColor: (d) => [d.glowRgb[0], d.glowRgb[1], d.glowRgb[2], 95],
						getWidth: (d) => styleFor(d, true).glowWidthPx,
						getOffset: (d) => offsetForWidth(d, styleFor(d, true).glowWidthPx),
						extensions: [PATH_OFFSET_EXT],
						widthUnits: 'pixels',
						capRounded: true,
						jointRounded: true,
						antialiasing: true,
						pickable: false,
						parameters: SHARED_GL_PARAMETERS,
						updateTriggers: {
							getWidth: focusTrigger,
							getOffset: focusOffsetTrigger
						}
					}),
					new PathLayer<LineSegmentDatum, OffsetPathProps>({
						id: 'transit-focus-rim',
						data: focusSegments,
						getPath: (d) => d.path,
						getColor: [255, 255, 255, 225],
						getWidth: (d) => styleFor(d, true).rimWidthPx,
						getOffset: (d) => offsetForWidth(d, styleFor(d, true).rimWidthPx),
						extensions: [PATH_OFFSET_EXT],
						widthUnits: 'pixels',
						capRounded: true,
						jointRounded: true,
						antialiasing: true,
						pickable: false,
						parameters: SHARED_GL_PARAMETERS,
						updateTriggers: {
							getWidth: focusTrigger,
							getOffset: focusOffsetTrigger
						}
					}),
					new PathLayer<LineSegmentDatum, OffsetPathProps>({
						id: 'transit-focus-core',
						data: focusSegments,
						getPath: (d) => d.path,
						getColor: (d) => [d.enhancedRgb[0], d.enhancedRgb[1], d.enhancedRgb[2], 255],
						getWidth: (d) => styleFor(d, true).coreWidthPx,
						getOffset: (d) => offsetForWidth(d, styleFor(d, true).coreWidthPx),
						extensions: [PATH_OFFSET_EXT],
						widthUnits: 'pixels',
						capRounded: true,
						jointRounded: true,
						antialiasing: true,
						pickable: true,
						parameters: SHARED_GL_PARAMETERS,
						updateTriggers: {
							getWidth: focusTrigger,
							getOffset: focusOffsetTrigger
						}
					})
				);
			}
		}

		this.overlay.setProps({ layers });
	}

	public destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;

		if (this.zoomRafId !== null) {
			cancelAnimationFrame(this.zoomRafId);
			this.zoomRafId = null;
		}
		if (this.clearClickTimeoutId !== null) {
			clearTimeout(this.clearClickTimeoutId);
			this.clearClickTimeoutId = null;
		}

		for (const listener of this.mapListeners) {
			listener.remove();
		}
		this.mapListeners = [];

		document.removeEventListener('keydown', this.keydownHandler);
		this.map.getDiv().removeEventListener('mouseleave', this.mapMouseOutHandler);
		this.map.setOptions({ draggableCursor: null });

		this.tooltipEl.remove();
		this.overlay.finalize();
	}
}
