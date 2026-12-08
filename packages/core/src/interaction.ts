import type { ObjectHit } from './objects/types.js';
import type { PaneId } from './render/renderer.js';

export interface HitRegion {
  area: 'plot' | 'priceAxis' | 'timeAxis' | 'paneBorder' | 'none';
  pane: PaneId | null;
  /** paneBorder: index of the pane below the border. */
  border?: number;
}

/** What the interaction layer needs from the chart. Kept narrow so gestures stay testable. */
export interface InteractionHost {
  hitTest(x: number, y: number): HitRegion;
  plotWidth(): number;
  setCrosshair(x: number, y: number, source: 'mouse' | 'touch'): void;
  clearCrosshair(): void;
  panTime(dx: number): void;
  zoomTime(anchorX: number, factor: number): void;
  /** 확대·축소 애니메이션 is on (ChartSettings.zoomAnimation): wheel zoom eases in. */
  zoomEase(): boolean;
  /** 이동 관성 is on (ChartSettings.scrollInertia): mouse drags glide on, sideways wheel eases. */
  inertia(): boolean;
  /**
   * Pans a pane's axis by `dy`. `total`: how far the drag has gone since the press, for a pane on
   * 자동 맞춤 to decide whether this is a drag up or down (that frees it) or a sideways pan.
   */
  panPrice(pane: PaneId, dy: number, total?: { dx: number; dy: number }): void;
  scalePrice(pane: PaneId, factor: number): void;
  resetPriceScale(pane: PaneId): void;
  resetView(): void;
  /** Drag of the border above pane `index`. */
  resizePane(index: number, dy: number): void;
  resetPaneSizes(): void;

  // Objects (drawings, order lines)
  /** A drawing tool is armed: presses create drawings instead of panning. */
  toolActive(): boolean;
  /** The CSS cursor over the plot when nothing under it asks for another. */
  plotCursor(): string;
  /** The eraser cursor is on: a click on a drawing deletes it. */
  erasing(): boolean;
  hitObject(x: number, y: number, touch: boolean): ObjectHit | null;
  /** The object is a drawing that is selected now (on touch only a selected drawing is dragged). */
  drawingSelected(hit: ObjectHit): boolean;
  drawAt(x: number, y: number): void;
  drawPreview(x: number, y: number): void;
  drawRelease(x: number, y: number, moved: boolean): void;
  objectDown(hit: ObjectHit, x: number, y: number): void;
  objectMove(x: number, y: number): void;
  objectUp(moved: boolean): void;
  /** Mouse hover over an object (or nothing) — e.g. to show a fill tooltip. */
  hoverObject(hit: ObjectHit | null): void;
  clearSelection(): void;
  /** A click (or tap) on the plot that didn't drag: (x, y) in px. */
  plotClick?(x: number, y: number): void;
  /** Mouse right-click at (x, y). Return true to suppress the browser's own menu. */
  contextMenu(x: number, y: number): boolean;
}

type Mode =
  | 'idle'
  | 'pending'
  | 'pan'
  | 'crosshair'
  | 'pinch'
  | 'priceScale'
  | 'timeScale'
  | 'paneResize'
  | 'draw'
  | 'object';
interface Point {
  x: number;
  y: number;
}

const LONG_PRESS_MS = 400;
const MOVE_SLOP = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 24;
const VELOCITY_WINDOW_MS = 100;
const KINETIC_MIN_VELOCITY = 0.15; // px/ms
const KINETIC_STOP_VELOCITY = 0.02;
const KINETIC_FRICTION = 0.995; // per ms
/** 부드러운 스크롤·확대: a drag let go glides from a slower flick, and further. */
const SMOOTH_KINETIC_MIN_VELOCITY = 0.05;
const SMOOTH_KINETIC_FRICTION = 0.9965;
/** Wheel zoom / scroll eased in: the share of what's left applied each frame (≈ 120 ms to settle). */
const SMOOTH_EASE = 0.28;
/**
 * Wheel zoom per pixel of wheel: a mouse notch (100 px in Chrome · Edge · Safari) changes the bars on
 * screen by about 7%, in small steps as TradingView does (it was 14%).
 */
const WHEEL_ZOOM_SPEED = 0.0007;
/** A wheel that counts in lines (Firefox: 3 lines a notch): a line as about a third of a notch. */
const WHEEL_LINE_PX = 33;
const PINCH_WHEEL_ZOOM_SPEED = 0.01;
const AXIS_DRAG_SPEED = 0.004;

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Unified mouse / touch / pen gestures on top of Pointer Events.
 *
 * Desktop: hover = crosshair, drag = pan, wheel = zoom (trackpad pinch too), horizontal wheel = pan,
 *          axis drag = axis scale, double-click = reset.
 * Touch:   drag = pan with inertia, pinch = zoom, long-press = crosshair (magnet to close unless settings.touchCrosshairSnap is off),
 *          double-tap = reset. Vertical swipes are left to the page (`touch-action: pan-y`).
 *          A drawing moves only once tapped (selected), as on TradingView: a drag over one that
 *          isn't selected pans the chart.
 */
export class Interaction {
  private readonly pointers = new Map<number, Point>();
  private mode: Mode = 'idle';
  private touch = false;
  private moved = false;
  private start: Point = { x: 0, y: 0 };
  private last: Point = { x: 0, y: 0 };
  private region: HitRegion = { area: 'none', pane: null };
  private longPressTimer: ReturnType<typeof setTimeout> | undefined;
  private samples: { t: number; x: number }[] = [];
  private kineticFrame = 0;
  /** 부드러운 스크롤·확대: wheel zoom (log factor) and scroll (px) still to apply, eased in per frame. */
  private easeZoom = 0;
  private easePan = 0;
  private easeAnchor = 0;
  private easeFrame = 0;
  private pinchDistance = 0;
  private pinchMid: Point = { x: 0, y: 0 };
  private lastTap = { t: 0, x: 0, y: 0 };
  /** Touch: the drawing (not selected) under the press. A tap selects it; a drag pans. */
  private tapDrawing: ObjectHit | null = null;
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly host: InteractionHost,
    private readonly el: HTMLElement,
  ) {
    el.style.touchAction = 'pan-y';
    el.style.cursor = host.plotCursor();
    this.listen('pointerdown', this.onPointerDown);
    this.listen('pointermove', this.onPointerMove);
    this.listen('pointerup', this.onPointerUp);
    this.listen('pointercancel', this.onPointerCancel);
    this.listen('pointerleave', this.onPointerLeave);
    this.listen('wheel', this.onWheel, { passive: false });
    this.listen('dblclick', this.onDoubleClick);
    this.listen('touchmove', this.onTouchMove, { passive: false });
    this.listen('contextmenu', this.onContextMenu);
  }

  destroy(): void {
    this.stopKinetic();
    this.stopEase();
    clearTimeout(this.longPressTimer);
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.length = 0;
  }

  private listen<K extends keyof HTMLElementEventMap>(
    type: K,
    handler: (e: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    const bound = handler.bind(this) as EventListener;
    this.el.addEventListener(type, bound, options);
    this.cleanups.push(() => this.el.removeEventListener(type, bound, options));
  }

  private local(e: { clientX: number; clientY: number }): Point {
    const rect = this.el.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  // ── Pointer lifecycle ────────────────────────────────────────────────

  private onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    this.stopKinetic();
    this.stopEase();
    const p = this.local(e);
    this.pointers.set(e.pointerId, p);
    this.el.setPointerCapture?.(e.pointerId);
    this.touch = e.pointerType !== 'mouse';

    if (this.pointers.size === 2) {
      this.beginPinch();
      return;
    }
    if (this.pointers.size > 2) return;

    this.start = p;
    this.last = p;
    this.moved = false;
    this.samples = [{ t: this.view().performance.now(), x: p.x }];
    this.region = this.host.hitTest(p.x, p.y);
    this.tapDrawing = null;

    switch (this.region.area) {
      case 'priceAxis':
        this.mode = 'priceScale';
        break;
      case 'timeAxis':
        this.mode = 'timeScale';
        break;
      case 'paneBorder':
        this.mode = 'paneResize';
        break;
      case 'plot': {
        if (this.host.toolActive()) {
          this.mode = 'draw';
          this.host.drawAt(p.x, p.y);
          if (!this.touch) this.host.setCrosshair(p.x, p.y, 'mouse');
          break;
        }
        const hit = this.host.hitObject(p.x, p.y, this.touch);
        // A finger on a drawing that isn't selected doesn't grab it (panning past one moved it):
        // it pans like empty plot, and a tap selects it (handled on release).
        if (hit && this.touch && hit.kind === 'drawing' && !this.host.drawingSelected(hit)) this.tapDrawing = hit;
        else if (hit) {
          this.mode = 'object';
          this.host.objectDown(hit, p.x, p.y);
          break;
        }
        this.host.clearSelection();
        if (this.touch) {
          this.mode = 'pending';
          this.longPressTimer = setTimeout(() => this.onLongPress(), LONG_PRESS_MS);
        } else {
          this.mode = 'pan';
          this.el.style.cursor = 'grabbing';
        }
        break;
      }
      default:
        this.mode = 'idle';
    }
  }

  private onLongPress(): void {
    if (this.mode !== 'pending') return;
    this.mode = 'crosshair';
    this.host.setCrosshair(this.last.x, this.last.y, 'touch');
    navigator.vibrate?.(8);
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.local(e);
    if (!this.pointers.has(e.pointerId)) {
      if (e.pointerType === 'mouse' && this.mode === 'idle') this.hover(p);
      return;
    }
    this.pointers.set(e.pointerId, p);
    if (!this.moved && dist(p, this.start) > MOVE_SLOP) this.moved = true;

    switch (this.mode) {
      case 'pinch':
        this.updatePinch();
        return;
      case 'draw':
        this.host.drawPreview(p.x, p.y);
        if (!this.touch) this.host.setCrosshair(p.x, p.y, 'mouse');
        break;
      case 'object':
        this.host.objectMove(p.x, p.y);
        break;
      case 'pending':
        if (!this.moved) return;
        clearTimeout(this.longPressTimer);
        this.mode = 'pan';
        this.pan(p);
        break;
      case 'pan':
        this.pan(p);
        if (!this.touch) this.host.setCrosshair(p.x, p.y, 'mouse');
        break;
      case 'crosshair':
        this.host.setCrosshair(p.x, p.y, 'touch');
        break;
      case 'priceScale':
        if (this.region.pane) this.host.scalePrice(this.region.pane, Math.exp((p.y - this.last.y) * AXIS_DRAG_SPEED));
        break;
      case 'timeScale':
        this.host.zoomTime(this.host.plotWidth(), Math.exp((p.x - this.last.x) * AXIS_DRAG_SPEED));
        break;
      case 'paneResize':
        if (this.region.border) this.host.resizePane(this.region.border, p.y - this.last.y);
        break;
    }
    this.last = p;
  }

  private onPointerUp(e: PointerEvent): void {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.local(e);
    this.pointers.delete(e.pointerId);
    clearTimeout(this.longPressTimer);

    if (this.mode === 'pinch') {
      this.endPinch();
      return;
    }
    if (this.mode === 'draw') this.host.drawRelease(p.x, p.y, this.moved);
    if (this.mode === 'object') this.host.objectUp(this.moved);
    // A tap on a drawing that wasn't selected: select it (as a press-and-release on it would).
    const tapped = this.tapDrawing;
    this.tapDrawing = null;
    if (tapped && this.mode === 'pending' && !this.moved) {
      this.host.objectDown(tapped, this.start.x, this.start.y);
      this.host.objectUp(false);
      this.mode = 'idle';
      return;
    }
    const tapModes: Mode[] = ['pending', 'priceScale', 'timeScale', 'paneResize'];
    if (this.touch && !this.moved && tapModes.includes(this.mode)) this.handleTap(p);
    // A press on the plot that didn't move: a click (a mouse press starts as a pan, a touch as pending).
    if (!this.moved && (this.mode === 'pan' || this.mode === 'pending') && this.region.area === 'plot') this.host.plotClick?.(p.x, p.y);
    if (this.mode === 'pan') this.startKinetic();
    if (this.mode === 'crosshair') this.host.clearCrosshair();

    this.mode = 'idle';
    if (!this.touch) this.hover(p);
  }

  private onPointerCancel(e: PointerEvent): void {
    // Fired when the browser takes over (e.g. vertical page scroll on touch).
    this.pointers.delete(e.pointerId);
    clearTimeout(this.longPressTimer);
    this.tapDrawing = null;
    if (this.mode === 'pinch' && this.pointers.size > 0) {
      this.endPinch();
      return;
    }
    if (this.mode === 'object') this.host.objectUp(this.moved);
    if (this.mode === 'crosshair' || this.touch) this.host.clearCrosshair();
    this.mode = 'idle';
  }

  private onPointerLeave(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && this.mode === 'idle') {
      this.host.clearCrosshair();
      this.host.hoverObject(null);
    }
  }

  private hover(p: Point): void {
    const region = this.host.hitTest(p.x, p.y);
    let cursor =
      region.area === 'priceAxis' ? 'ns-resize' : region.area === 'timeAxis' ? 'ew-resize' : region.area === 'paneBorder' ? 'row-resize' : this.host.plotCursor();
    let hovered: ObjectHit | null = null;
    if (region.area === 'plot') {
      if (this.host.toolActive()) {
        this.host.drawPreview(p.x, p.y);
      } else {
        const hit = this.host.hitObject(p.x, p.y, false);
        hovered = hit;
        if (hit?.kind === 'order') cursor = hit.part === 'cancel' ? 'pointer' : 'ns-resize';
        else if (hit?.kind === 'execution') cursor = 'pointer';
        else if (hit?.kind === 'drawing' && this.host.erasing()) cursor = this.host.plotCursor();
        else if (hit) cursor = hit.part === 'body' ? 'move' : 'grab';
      }
    }
    this.host.hoverObject(hovered);
    this.el.style.cursor = cursor;
    if (region.area === 'plot') this.host.setCrosshair(p.x, p.y, 'mouse');
    else this.host.clearCrosshair();
  }

  private pan(p: Point): void {
    this.host.panTime(p.x - this.last.x);
    if (this.region.pane) this.host.panPrice(this.region.pane, p.y - this.last.y, { dx: p.x - this.start.x, dy: p.y - this.start.y });
    const t = this.view().performance.now();
    this.samples.push({ t, x: p.x });
    while (this.samples.length > 2 && t - this.samples[0]!.t > VELOCITY_WINDOW_MS) this.samples.shift();
  }

  private handleTap(p: Point): void {
    const t = this.view().performance.now();
    const isDouble = t - this.lastTap.t < DOUBLE_TAP_MS && dist(p, this.lastTap) < DOUBLE_TAP_SLOP;
    if (isDouble) {
      this.lastTap.t = 0;
      if (this.region.area === 'priceAxis' && this.region.pane) this.host.resetPriceScale(this.region.pane);
      else if (this.region.area === 'paneBorder') this.host.resetPaneSizes();
      else this.host.resetView();
    } else {
      this.lastTap = { t, x: p.x, y: p.y };
    }
  }

  // ── Pinch ───────────────────────────────────────────────────────────

  private pinchPoints(): [Point, Point] {
    const [a, b] = [...this.pointers.values()];
    return [a!, b!];
  }

  private beginPinch(): void {
    clearTimeout(this.longPressTimer);
    this.host.clearCrosshair();
    this.mode = 'pinch';
    const [a, b] = this.pinchPoints();
    this.pinchDistance = dist(a, b);
    this.pinchMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  private updatePinch(): void {
    if (this.pointers.size < 2) return;
    const [a, b] = this.pinchPoints();
    const d = dist(a, b);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (this.pinchDistance > 0 && d > 0) this.host.zoomTime(mid.x, d / this.pinchDistance);
    this.host.panTime(mid.x - this.pinchMid.x);
    this.pinchDistance = d;
    this.pinchMid = mid;
  }

  private endPinch(): void {
    const remaining = [...this.pointers.values()][0];
    if (remaining) {
      // Continue as a one-finger pan from where the finger is, without jumping.
      this.mode = 'pan';
      this.moved = true;
      this.last = remaining;
      this.start = remaining;
      this.region = this.host.hitTest(remaining.x, remaining.y);
      this.samples = [];
    } else {
      this.mode = 'idle';
    }
  }

  // ── Inertia ─────────────────────────────────────────────────────────

  /** The chart's own window (frames run there, even when it is a picture-in-picture window). */
  private view(): Window {
    return this.el.ownerDocument.defaultView ?? window;
  }

  private startKinetic(): void {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t - first.t <= 0 || this.view().performance.now() - last.t > 50) return;
    let velocity = (last.x - first.x) / (last.t - first.t);
    // 이동 관성 off: a mouse drag stops where it was let go (a finger's flick always glides).
    if (!this.touch && !this.host.inertia()) return;
    const smooth = !this.touch;
    if (Math.abs(velocity) < (smooth ? SMOOTH_KINETIC_MIN_VELOCITY : KINETIC_MIN_VELOCITY)) return;
    const friction = smooth ? SMOOTH_KINETIC_FRICTION : KINETIC_FRICTION;

    let prev = this.view().performance.now();
    const step = (now: number) => {
      const dt = Math.max(0, Math.min(32, now - prev));
      prev = now;
      this.host.panTime(velocity * dt);
      velocity *= friction ** dt;
      this.kineticFrame = Math.abs(velocity) > KINETIC_STOP_VELOCITY ? this.view().requestAnimationFrame(step) : 0;
    };
    this.kineticFrame = this.view().requestAnimationFrame(step);
  }

  private stopKinetic(): void {
    if (this.kineticFrame) this.view().cancelAnimationFrame(this.kineticFrame);
    this.kineticFrame = 0;
  }

  /** Wheel zoom / scroll for 부드러운 스크롤·확대: added to what's still to go, applied over a few frames. */
  private ease(zoomLog: number, panPx: number, anchorX: number): void {
    this.easeZoom += zoomLog;
    this.easePan += panPx;
    this.easeAnchor = anchorX;
    if (this.easeFrame) return;
    const step = () => {
      const done = Math.abs(this.easeZoom) < 0.0015 && Math.abs(this.easePan) < 0.5;
      const z = done ? this.easeZoom : this.easeZoom * SMOOTH_EASE;
      const p = done ? this.easePan : this.easePan * SMOOTH_EASE;
      if (z) this.host.zoomTime(this.easeAnchor, Math.exp(z));
      if (p) this.host.panTime(p);
      this.easeZoom -= z;
      this.easePan -= p;
      this.easeFrame = done ? 0 : this.view().requestAnimationFrame(step);
    };
    this.easeFrame = this.view().requestAnimationFrame(step);
  }

  private stopEase(): void {
    if (this.easeFrame) this.view().cancelAnimationFrame(this.easeFrame);
    this.easeFrame = 0;
    this.easeZoom = 0;
    this.easePan = 0;
  }

  // ── Wheel / misc ────────────────────────────────────────────────────

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    this.stopKinetic();
    const p = this.local(e);
    const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : e.deltaMode === 2 ? this.el.clientHeight : 1;
    let dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const region = this.host.hitTest(p.x, p.y);

    if (region.area === 'priceAxis' && region.pane) {
      this.host.scalePrice(region.pane, Math.exp(dy * 0.002));
      return;
    }
    if (e.ctrlKey) {
      // Trackpad pinch arrives as ctrl+wheel.
      this.host.zoomTime(p.x, Math.exp(-dy * PINCH_WHEEL_ZOOM_SPEED));
      return;
    }
    if (e.shiftKey && dx === 0) dx = dy;
    const sideways = Math.abs(dx) > Math.abs(dy) || e.shiftKey;
    const anchor = Math.min(p.x, this.host.plotWidth());
    if (sideways) {
      if (this.host.inertia()) this.ease(0, -dx, anchor);
      else this.host.panTime(-dx);
    } else if (this.host.zoomEase()) this.ease(-dy * WHEEL_ZOOM_SPEED, 0, anchor);
    else this.host.zoomTime(anchor, Math.exp(-dy * WHEEL_ZOOM_SPEED));
  }

  private onDoubleClick(e: MouseEvent): void {
    if (this.touch) return; // touch double-taps are handled in handleTap
    const p = this.local(e);
    // On a drawing the two clicks already selected it (and, for text, opened its field).
    if (this.host.hitObject(p.x, p.y, false)) return;
    const region = this.host.hitTest(p.x, p.y);
    if (region.area === 'priceAxis' && region.pane) this.host.resetPriceScale(region.pane);
    else if (region.area === 'paneBorder') this.host.resetPaneSizes();
    else if (region.area !== 'none') this.host.resetView();
  }

  private onTouchMove(e: TouchEvent): void {
    // Once a gesture belongs to the chart, stop the page from scrolling.
    if (this.mode !== 'idle' && this.mode !== 'pending') e.preventDefault();
  }

  private onContextMenu(e: MouseEvent): void {
    if (this.touch) {
      e.preventDefault(); // long-press would otherwise open the context menu
      return;
    }
    const p = this.local(e);
    if (this.host.contextMenu(p.x, p.y)) e.preventDefault();
  }
}
