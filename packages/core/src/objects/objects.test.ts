import { describe, expect, it, vi } from 'vitest';
import { DrawingManager, drawingRegistry, type DrawingDefinition } from './drawings.js';
import { TradingLayer } from './trading.js';
import type { PaneCoords } from './types.js';

/** 1 bar = 10px = 1000ms, price = 1000 - y. */
const coords: PaneCoords = {
  plotWidth: 1000,
  height: 1000,
  timeToX: (t) => t / 100,
  timeToIndex: (t) => t / 1000,
  pointAt: (x, y) => ({ time: Math.round(x / 10) * 1000, price: 1000 - y }),
  priceToY: (p) => 1000 - p,
  yToPrice: (y) => 1000 - y,
  snapPrice: (p) => Math.round(p),
  formatPrice: (p) => String(p),
};

describe('DrawingManager', () => {
  it('아래 칸에 그리기: a drawing remembers its pane, and shows and is picked only there', () => {
    const m = new DrawingManager(() => undefined);
    const shown = new Set(['main', 'macd_1']);
    m.paneOf = (d) => (!d.pane ? 'main' : shown.has(d.pane) ? d.pane : null);
    m.setTool('trendline');
    m.createAt(coords, 100, 500, { pane: 'macd_1', paneType: 'macd' });
    expect(m.draftPane).toBe('macd_1');
    m.createAt(coords, 300, 300);
    m.setTool('horizontal');
    m.createAt(coords, 500, 600, { pane: 'main', paneType: 'main' });
    const [line, level] = m.drawings;
    expect(line).toMatchObject({ pane: 'macd_1', paneType: 'macd' });
    expect(level!.pane).toBeUndefined();
    // Picked on its own pane only.
    m.select(null);
    expect(m.hitTest(coords, 200, 400, 4, 'macd_1')).toMatchObject({ id: line!.id });
    expect(m.hitTest(coords, 200, 400, 4)).toBeNull();
    expect(m.hitTest(coords, 900, 600, 4)).toMatchObject({ id: level!.id });
    // Its pane gone: kept, but neither shown nor picked.
    shown.delete('macd_1');
    expect(m.hitTest(coords, 200, 400, 4, 'macd_1')).toBeNull();
    expect(m.drawings).toHaveLength(2);
  });

  it('수평 맞추기: the trend line being drawn keeps its end at the start price; a selected one is leveled', () => {
    const m = new DrawingManager(() => undefined);
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.previewAt(coords, 200, 400);
    expect(m.level()).toBe(true);
    m.previewAt(coords, 250, 300);
    m.createAt(coords, 300, 200);
    expect(m.drawings[0]!.points.map((p) => p.price)).toEqual([500, 500]);
    // Drawn without it, then leveled once selected.
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 300);
    const id = m.drawings[1]!.id;
    m.select(id);
    expect(m.level()).toBe(true);
    expect(m.drawings[1]!.points.map((p) => p.price)).toEqual([500, 500]);
    // 연속 그리기: the tool stays armed and nothing is selected — the line just drawn is leveled.
    m.select(null);
    m.keepTool = true;
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 250);
    expect(m.selectedId).toBeNull();
    expect(m.level()).toBe(true);
    expect(m.drawings.at(-1)!.points.map((p) => p.price)).toEqual([500, 500]);
    m.keepTool = false;
    m.setTool(null);
    // Not a line (a Fib retracement): nothing.
    m.setTool('fibonacci');
    m.createAt(coords, 100, 500);
    expect(m.level()).toBe(false);
  });

  it('a second click on the same spot is not a point: no drawing of no size', () => {
    const m = new DrawingManager(() => undefined);
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 102, 501);
    expect(m.drawings).toHaveLength(0);
    m.createAt(coords, 300, 300);
    expect(m.drawings).toHaveLength(1);
  });

  it('creates a trendline with click-click and disarms the tool', () => {
    const changes: string[] = [];
    const m = new DrawingManager((c) => changes.push(c));
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.previewAt(coords, 200, 400);
    expect(m.drawings).toHaveLength(0);
    m.createAt(coords, 300, 300);
    expect(m.drawings).toHaveLength(1);
    expect(m.drawings[0]!.points).toEqual([
      { time: 10_000, price: 500 },
      { time: 30_000, price: 700 },
    ]);
    expect(m.tool).toBeNull();
    expect(m.selectedId).toBe(m.drawings[0]!.id);
    expect(changes).toContain('commit');
  });

  it('순서: front / forward / backward / back, and the top one is picked first', () => {
    const m = new DrawingManager(() => {});
    const line = (id: string) => ({ id, type: 'horizontal', points: [{ time: 10_000, price: 500 }] });
    m.set([line('a'), line('b'), line('c')]);
    const order = () => m.drawings.map((d) => d.id).join('');
    expect(m.canReorder('c', 'front')).toBe(false);
    expect(m.reorder('a', 'front')).toBe(true);
    expect(order()).toBe('bca');
    // All three sit on one price: the one drawn last (on top) is the one a click picks.
    expect((m.hitTest(coords, 100, 500, 4) as { id?: string } | null)?.id).toBe('a');
    m.reorder('a', 'backward');
    expect(order()).toBe('bac');
    m.reorder('c', 'back');
    expect(order()).toBe('cba');
    expect(m.reorder('c', 'backward')).toBe(false);
    m.reorder('b', 'forward');
    expect(order()).toBe('cab');
  });

  it('creates with drag-to-draw and a single click for horizontal lines', () => {
    const m = new DrawingManager(() => {});
    m.setTool('fibonacci');
    m.createAt(coords, 100, 500);
    m.previewAt(coords, 150, 450);
    m.releaseAt(coords, 200, 400, true);
    expect(m.drawings[0]!.points[1]).toEqual({ time: 20_000, price: 600 });

    m.setTool('horizontal');
    m.createAt(coords, 500, 250);
    expect(m.drawings).toHaveLength(2);
    expect(m.drawings[1]!.points).toEqual([{ time: 50_000, price: 750 }]);
  });

  it('freehand tools take a point every few px while dragging and finish on release', () => {
    const brush: DrawingDefinition = { type: 'brush', name: { ko: '브러시', en: 'Brush' }, clicks: 2, freehand: true, distance: () => 99, render: () => {} };
    const m = new DrawingManager(() => {}, drawingRegistry([brush]));
    m.setTool('brush');
    m.createAt(coords, 100, 500);
    for (let x = 101; x <= 140; x++) m.previewAt(coords, x, 500);
    expect(m.drawings).toHaveLength(0);
    m.releaseAt(coords, 140, 500, true);
    expect(m.drawings).toHaveLength(1);
    // 100, then one every ≥ 3 px: 103, 106, … 139
    expect(m.drawings[0]!.points.length).toBe(1 + 13);
    expect(m.tool).toBeNull();
  });

  it('keepArmed: a brush stays armed stroke after stroke; transient: a ruler goes with the next clear', () => {
    const brush: DrawingDefinition = { type: 'brush', name: { ko: 'b', en: 'b' }, clicks: 2, freehand: true, keepArmed: true, distance: () => 99, render: () => {} };
    const ruler: DrawingDefinition = { type: 'ruler', name: { ko: 'r', en: 'r' }, clicks: 2, transient: true, distance: () => 99, render: () => {} };
    const m = new DrawingManager(() => {}, drawingRegistry([brush, ruler]));
    m.setTool('brush');
    for (const y of [500, 400]) {
      m.createAt(coords, 100, y);
      for (let x = 101; x <= 120; x++) m.previewAt(coords, x, y);
      m.releaseAt(coords, 120, y, true);
    }
    expect(m.drawings).toHaveLength(2);
    expect(m.tool).toBe('brush');
    m.setTool('ruler');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 400);
    expect(m.tool).toBeNull();
    expect(m.drawings.map((d) => d.type)).toEqual(['brush', 'brush', 'ruler']);
    expect(m.clearTransient()).toBe(true);
    expect(m.drawings.map((d) => d.type)).toEqual(['brush', 'brush']);
    expect(m.selectedId).toBeNull();
    expect(m.clearTransient()).toBe(false);
  });

  it('a text tool placed without text asks for its text; locked or textless drawings never do', () => {
    const note: DrawingDefinition = { type: 'note', name: { ko: '메모', en: 'Note' }, clicks: 1, text: true, distance: () => 0, render: () => {} };
    const changes: string[] = [];
    const m = new DrawingManager((c) => changes.push(c), drawingRegistry([note]));
    m.setTool('note');
    m.createAt(coords, 100, 500);
    expect(changes.slice(-1)).toEqual(['text']);
    expect(m.textEditId).toBe(m.drawings[0]!.id);
    expect(m.textEditable(m.drawings[0]!.id)).toBe(true);
    m.textEditId = null;
    // A trend line has no text; a locked note can't be typed in.
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 500);
    expect(m.textEditable(m.drawings[m.drawings.length - 1]!.id)).toBe(false);
    m.update(m.drawings[0]!.id, { style: { locked: true } });
    expect(m.textEditable(m.drawings[0]!.id)).toBe(false);
  });

  it('locked drawings select but do not drag', () => {
    const m = new DrawingManager(() => {});
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 500);
    const d = m.drawings[0]!;
    m.update(d.id, { style: { locked: true, width: 3, dash: 'dashed' } });
    m.beginDrag(coords, d.id, 'body', 200, 500);
    m.dragTo(coords, 250, 450);
    m.endDrag(true);
    expect(m.drawings[0]!.points[0]).toEqual({ time: 10_000, price: 500 });
    expect(m.selectedId).toBe(d.id);
  });

  it('render context passes style, bars and helpers to the tool', () => {
    const seen: unknown[] = [];
    const tool: DrawingDefinition = {
      type: 'probe',
      name: { ko: '확인', en: 'Probe' },
      clicks: 1,
      distance: () => 99,
      render: (_d, rc) => seen.push([rc.width(2), rc.dash([1, 1]), rc.style.text, rc.bars.length, rc.barIndexAt(5)]),
    };
    const m = new DrawingManager(() => {}, drawingRegistry([tool]));
    m.set([{ id: 'a', type: 'probe', points: [{ time: 0, price: 1 }], style: { width: 3, dash: 'dotted', text: '메모' } }]);
    const painter = { ctx: { save() {}, restore() {} } } as never;
    m.render({ painter, coords, palette: { accent: '#000', background: '#fff' } as never }, [], [{ time: 0, open: 1, high: 1, low: 1, close: 1 }], () => 7);
    expect(seen).toEqual([[3, [1.5, 3], '메모', 1, 7]]);
  });

  it('hit-tests and drags handles and bodies', () => {
    const m = new DrawingManager(() => {});
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 500);
    const id = m.drawings[0]!.id;

    expect(m.hitTest(coords, 200, 503, 5)).toEqual({ kind: 'drawing', id, part: 'body' });
    expect(m.hitTest(coords, 200, 520, 5)).toBeNull();
    expect(m.hitTest(coords, 301, 499, 5)).toEqual({ kind: 'drawing', id, part: 1 });

    m.beginDrag(coords, id, 'body', 200, 500);
    m.dragTo(coords, 250, 450);
    m.endDrag(true);
    expect(m.drawings[0]!.points).toEqual([
      { time: 15_000, price: 550 },
      { time: 35_000, price: 550 },
    ]);
  });

  it('Esc cancels a draft, then deselects', () => {
    const m = new DrawingManager(() => {});
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.cancel();
    expect(m.tool).toBeNull();
    m.createAt(coords, 100, 500); // no tool: ignored
    expect(m.drawings).toHaveLength(0);
  });
});

describe('handles that set settings (dragHandle)', () => {
  it('a knob drag changes options, not points; other handles still move points', () => {
    const knob: DrawingDefinition = {
      type: 'knob-test',
      name: { ko: '노브', en: 'Knob' },
      clicks: 1,
      handles: (g, d) => {
        const [x, y] = g.points[0]!;
        const size = Number(d.style?.options?.size ?? 20);
        return [[x, y], [x + size, y]];
      },
      dragHandle: (g, _d, index, x) => (index === 1 ? { size: Math.round(x - g.points[0]![0]) } : null),
      distance: (g, x, y) => Math.hypot(x - g.points[0]![0], y - g.points[0]![1]),
      render: () => {},
    };
    const m = new DrawingManager(() => {}, new Map([['knob-test', knob]]));
    m.setTool('knob-test');
    m.createAt(coords, 100, 500);
    const d = m.drawings[0]!;
    const at = { ...d.points[0]! };
    m.select(d.id);
    expect(m.hitTest(coords, 120, 500, 3)).toEqual({ kind: 'drawing', id: d.id, part: 1 });
    m.beginDrag(coords, d.id, 1, 120, 500);
    m.dragTo(coords, 160, 470);
    m.endDrag(true);
    expect(m.drawings[0]!.style?.options?.size).toBe(60);
    expect(m.drawings[0]!.points).toEqual([at]);
    m.beginDrag(coords, d.id, 0, 100, 500);
    m.dragTo(coords, 130, 500);
    m.endDrag(true);
    expect(m.drawings[0]!.points[0]!.price).toBe(at.price);
    expect(m.drawings[0]!.points[0]!.time).not.toBe(at.time);
  });
});

describe('TradingLayer orders', () => {
  it('moves an order on drag and reverts when onMove returns false', async () => {
    const layer = new TradingLayer(() => {});
    const onMove = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(undefined);
    const handle = layer.addOrder({ price: 100, quantity: 1, side: 'buy', onMove });

    expect(layer.hitTest((p) => 1000 - p, 500, 902, 5)).toEqual({ kind: 'order', id: handle.id, part: 'line' });

    layer.beginDrag(handle.id);
    layer.dragTo(120);
    layer.endDrag();
    expect(onMove).toHaveBeenCalledWith(120);
    await Promise.resolve();
    await Promise.resolve();
    expect(layer.hitTest((p) => 1000 - p, 500, 900, 2)?.kind).toBe('order'); // reverted to 100

    layer.beginDrag(handle.id);
    layer.dragTo(130);
    layer.endDrag();
    await Promise.resolve();
    await Promise.resolve();
    expect(layer.hitTest((p) => 1000 - p, 500, 870, 2)?.kind).toBe('order'); // kept at 130
  });

  it('is not draggable without onMove', () => {
    const layer = new TradingLayer(() => {});
    layer.addOrder({ price: 100, quantity: 1, side: 'sell' });
    expect(layer.hitTest((p) => 1000 - p, 500, 900, 5)).toBeNull();
  });
});

describe('snapToOhlc', () => {
  it('picks the OHLC value nearest to the pointer', async () => {
    const { snapToOhlc } = await import('./magnet.js');
    const bar = { time: 0, open: 100, high: 120, low: 90, close: 110 };
    const priceToY = (p: number) => 1000 - p * 5; // 120 → 400, 110 → 450, 100 → 500, 90 → 550
    expect(snapToOhlc(bar, 390, priceToY)).toBe(120);
    expect(snapToOhlc(bar, 460, priceToY)).toBe(110);
    expect(snapToOhlc(bar, 540, priceToY)).toBe(90);
  });
});

describe('자석: 약하게 · 강하게', () => {
  it('strong takes the nearest OHLC anywhere; weak only within a few px', async () => {
    const { magnetPrice, WEAK_MAGNET_PX } = await import('./magnet.js');
    const bar = { time: 0, open: 100, high: 120, low: 90, close: 110 };
    const priceToY = (p: number) => 1000 - p * 5; // 120 → 400, 110 → 450, 100 → 500, 90 → 550
    expect(magnetPrice(bar, 425 - 1, priceToY, 'strong')).toBe(120);
    expect(magnetPrice(bar, 425 - 1, priceToY, 'weak')).toBeNull(); // 24px from the high
    expect(magnetPrice(bar, 400 + WEAK_MAGNET_PX - 1, priceToY, 'weak')).toBe(120);
    expect(magnetPrice(bar, 400, priceToY, 'off')).toBeNull();
  });
});

describe('a tool remembers what was last picked for it', () => {
  it('settings (연장 · 로그 · 배경), levels and line style carry to the next drawing; text, lock and 보임 do not', () => {
    const defaults: string[] = [];
    const m = new DrawingManager((c) => c === 'defaults' && defaults.push(c));
    m.setTool('fibonacci');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 300);
    const first = m.drawings[0]!;
    const levels = [{ value: 0, on: true }, { value: 0.5, on: true, color: '#123456' }, { value: 1, on: false }];
    m.update(first.id, {
      color: '#7048E8',
      style: { width: 2, dash: 'dashed', options: { extendLeft: true, extendRight: true, log: true, background: false }, levels, text: 'memo', locked: true, intervals: { minutes: { on: false } } as never },
    });
    expect(defaults).toHaveLength(1);
    // Changing the first one later doesn't reach into what the next one got.
    m.setTool('fibonacci');
    m.createAt(coords, 400, 500);
    m.createAt(coords, 600, 300);
    const second = m.drawings[1]!;
    expect(second.color).toBe('#7048E8');
    expect(second.style).toEqual({ width: 2, dash: 'dashed', options: { extendLeft: true, extendRight: true, log: true, background: false }, levels });
    second.style!.options!.extendLeft = false;
    second.style!.levels![1]!.color = '#000000';
    expect(m.defaults.fibonacci!.style!.options!.extendLeft).toBe(true);
    expect(m.defaults.fibonacci!.style!.levels![1]!.color).toBe('#123456');
    // Another tool keeps its own.
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 300);
    expect(m.drawings[2]!.style).toBeUndefined();
  });

  it('기본 모양으로: color null drops it, and the tool starts plain again', () => {
    const m = new DrawingManager(() => {});
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 300, 300);
    const id = m.drawings[0]!.id;
    m.update(id, { color: '#F04452', style: { width: 3, options: { extendRight: true } } });
    m.update(id, { color: null, style: { text: 'kept' } });
    expect(m.drawings[0]!.color).toBeUndefined();
    expect(m.defaults.trendline).toEqual({});
    m.setTool('trendline');
    m.createAt(coords, 400, 500);
    m.createAt(coords, 600, 300);
    expect(m.drawings[1]!.color).toBeUndefined();
    expect(m.drawings[1]!.style).toBeUndefined();
  });
});

describe('custom drawing definitions', () => {
  /** One click → entry, target 10 above, stop 5 below, 3 bars wide; target/stop share their time. */
  const position: DrawingDefinition = {
    type: 'position',
    name: { ko: '포지션', en: 'Position' },
    clicks: 1,
    create: ([p]) => [p!, { time: p!.time + 3000, price: p!.price + 10 }, { time: p!.time + 3000, price: p!.price - 5 }],
    constrain: (pts, i) => (i === 0 ? pts : pts.map((p, j) => (j === 0 ? p : { ...p, time: pts[i]!.time }))),
    distance: (g, x, y) => Math.abs(y - g.points[0]![1]),
    render: () => {},
  };

  it('expands clicks with create() and keeps points consistent with constrain()', () => {
    const m = new DrawingManager(() => {}, drawingRegistry([position]));
    m.setTool('position');
    m.createAt(coords, 100, 500);
    const d = m.drawings[0]!;
    expect(d.points).toEqual([
      { time: 10_000, price: 500 },
      { time: 13_000, price: 510 },
      { time: 13_000, price: 495 },
    ]);
    // Drag the stop handle (index 2) right: the target follows in time.
    m.beginDrag(coords, d.id, 2, 130, 505);
    m.dragTo(coords, 200, 505);
    m.endDrag(true);
    expect(m.drawings[0]!.points[1]!.time).toBe(20_000);
  });

  it('rejects unknown tools and keeps unknown saved drawings without drawing them', () => {
    const m = new DrawingManager(() => {});
    expect(() => m.setTool('position')).toThrow();
    m.set([{ id: 'x', type: 'position', points: [{ time: 0, price: 1 }] }]);
    expect(m.drawings).toHaveLength(1);
    expect(m.hitTest(coords, 0, 999, 5)).toBeNull();
  });
});

describe('TradingLayer alerts', () => {
  it('drags alert lines like orders', () => {
    const layer = new TradingLayer(() => {});
    const onMove = vi.fn();
    const handle = layer.addAlert({ price: 100, onMove });
    expect(layer.hitTest((p) => 1000 - p, 500, 900, 5)).toEqual({ kind: 'order', id: handle.id, part: 'line' });
    layer.beginDrag(handle.id);
    layer.dragTo(110);
    layer.endDrag();
    expect(onMove).toHaveBeenCalledWith(110);
  });
});

describe('TradingLayer labels over lines', () => {
  const draw = (layer: TradingLayer) => {
    const calls: string[] = [];
    const painter = {
      ctx: { save() {}, restore() {} },
      pillWidth: (segs: { text: string }[]) => segs.reduce((w, s) => w + s.text.length * 7 + 16, 0),
      hLine: (y: number) => calls.push(`line ${y}`),
      vLine: () => calls.push('divider'),
      pill: (segs: { text: string }[]) => calls.push(`pill ${segs.map((s) => s.text).join(' | ')}`),
      text: () => {},
    } as never;
    const coords = { priceToY: (p: number) => 1000 - p, formatPrice: (p: number) => String(p), plotWidth: 800, height: 1000 } as never;
    layer.render({ painter, coords, palette: { up: 'g', down: 'r', text: 't', textSecondary: 's', background: 'b' } as never }, [], () => 0, () => 0, { position: 'P', buy: '매수', sell: '매도', alert: '알림' } as never, []);
    return calls;
  };

  it('every line first, the labels (and their ×) only in renderLabels, over them', () => {
    const layer = new TradingLayer(() => {});
    layer.addOrder({ price: 100, quantity: 1, side: 'buy', label: '지정가', onMove: () => {}, onCancel: () => {} });
    layer.addAlert({ price: 101, onMove: () => {}, onCancel: () => {} });
    const calls = draw(layer);
    expect(calls).toEqual(['line 900', 'line 899']);
    layer.renderLabels();
    expect(calls.slice(2)).toEqual(['pill × | 매수 지정가 1', 'divider', 'pill × | 알림', 'divider']);
    // Drawn once: the next frame renders again.
    layer.renderLabels();
    expect(calls).toHaveLength(6);
  });

  it("an order's × wins over an alert line running right by it", () => {
    const layer = new TradingLayer(() => {});
    const alert = layer.addAlert({ price: 101, onMove: () => {}, onCancel: () => {} });
    const order = layer.addOrder({ price: 100, quantity: 1, side: 'buy', label: '지정가', onMove: () => {}, onCancel: () => {} });
    draw(layer);
    const rects = (layer as unknown as { labelRects: Map<string, { cancel: { x: number; y: number; w: number; h: number } }> }).labelRects;
    const x = rects.get(order.id)!.cancel;
    // The alert's line is 1px away, inside the tolerance: still the order's ×.
    expect(layer.hitTest((p) => 1000 - p, x.x + x.w / 2, 900, 5)).toEqual({ kind: 'order', id: order.id, part: 'cancel' });
    // Away from the labels: the nearer line.
    expect(layer.hitTest((p) => 1000 - p, 400, 899.2, 5)).toEqual({ kind: 'order', id: alert.id, part: 'line' });
    expect(layer.hitTest((p) => 1000 - p, 400, 900.4, 5)).toEqual({ kind: 'order', id: order.id, part: 'line' });
  });

  it("an order's × is the label's left end, away from the price axis", () => {
    const layer = new TradingLayer(() => {});
    const order = layer.addOrder({ price: 100, quantity: 1, side: 'buy', label: '대기', onMove: () => {}, onCancel: () => {} });
    draw(layer);
    const rects = (layer as unknown as { labelRects: Map<string, { label: { x: number; w: number }; cancel: { x: number; w: number } }> }).labelRects.get(order.id)!;
    expect(rects.cancel.x).toBe(rects.label.x);
    expect(rects.cancel.x + rects.cancel.w).toBeLessThan(rects.label.x + rects.label.w);
  });
});

describe('DrawingManager: paths, 연속 그리기, hiding, remembered styles', () => {
  const path: DrawingDefinition = { type: 'path', name: { ko: '경로', en: 'Path' }, clicks: 2, open: true, distance: () => 0, render: () => {} };

  it('an open tool adds a point per click and finishes on a click on the last point', () => {
    const m = new DrawingManager(() => {}, drawingRegistry([path]));
    m.setTool('path');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 400);
    m.previewAt(coords, 250, 450);
    m.createAt(coords, 300, 500);
    expect(m.drawings).toHaveLength(0);
    m.createAt(coords, 302, 501); // the double-click's second click
    expect(m.drawings).toHaveLength(1);
    expect(m.drawings[0]!.points).toHaveLength(3);
    expect(m.tool).toBeNull();
  });

  it('an open tool finishes on a click on its first point, on Enter (finishOpen) or Esc', () => {
    const m = new DrawingManager(() => {}, drawingRegistry([path]));
    m.setTool('path');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 400);
    m.createAt(coords, 300, 500);
    m.createAt(coords, 101, 499);
    expect(m.drawings[0]!.points).toHaveLength(3);

    m.setTool('path');
    m.createAt(coords, 100, 500);
    expect(m.finishOpen()).toBe(false); // one point is too few
    m.createAt(coords, 200, 400);
    expect(m.finishOpen()).toBe(true);
    expect(m.drawings[1]!.points).toHaveLength(2);

    m.setTool('path');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 400);
    m.createAt(coords, 300, 300);
    m.cancel();
    expect(m.drawings[2]!.points).toHaveLength(3);
  });

  it('keeps the tool armed with keepTool', () => {
    const m = new DrawingManager(() => {});
    m.keepTool = true;
    m.setTool('horizontal');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 100, 600);
    expect(m.drawings).toHaveLength(2);
    expect(m.tool).toBe('horizontal');
  });

  it('hidden drawings are skipped when hit testing; hiding all is undone by arming a tool', () => {
    const m = new DrawingManager(() => {});
    m.setTool('horizontal');
    m.createAt(coords, 100, 500);
    const id = m.drawings[0]!.id;
    expect(m.hitTest(coords, 400, 500, 4)).toMatchObject({ kind: 'drawing', id });
    m.update(id, { style: { hidden: true } });
    expect(m.hitTest(coords, 400, 500, 4)).toBeNull();
    m.update(id, { style: {} });
    m.setHiddenAll(true);
    expect(m.hitTest(coords, 400, 500, 4)).toBeNull();
    m.setTool('trendline');
    expect(m.hiddenAll).toBe(false);
  });

  it('a new drawing starts with the last color and style picked for its tool', () => {
    const changes: string[] = [];
    const m = new DrawingManager((c) => changes.push(c));
    m.setTool('trendline');
    m.createAt(coords, 100, 500);
    m.createAt(coords, 200, 400);
    m.update(m.drawings[0]!.id, { color: '#F04452', style: { width: 3, dash: 'dashed', text: 'x', locked: true } });
    expect(changes).toContain('defaults');
    expect(m.defaults.trendline).toEqual({ color: '#F04452', style: { width: 3, dash: 'dashed' } });
    m.setTool('trendline');
    m.createAt(coords, 300, 500);
    m.createAt(coords, 400, 400);
    expect(m.drawings[1]!.color).toBe('#F04452');
    expect(m.drawings[1]!.style).toEqual({ width: 3, dash: 'dashed' });
  });
});
