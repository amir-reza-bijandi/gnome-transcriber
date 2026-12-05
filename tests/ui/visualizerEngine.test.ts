import { describe, expect, it } from 'vitest';
import type { PillVisualizerStyle } from '../../src/core/types.js';
import {
  DEFAULT_VISUALIZER_SENSITIVITY,
  MAX_VISUALIZER_SENSITIVITY,
  MIN_VISUALIZER_SENSITIVITY,
  PILL_VISUALIZER_STYLES,
  VISUALIZER_BAR_COUNT,
  VISUALIZER_HEIGHT,
  VISUALIZER_WIDTH,
  VisualizerEngine,
  clampVisualizerSensitivity,
  drawVisualizer,
  generateDemoLevels,
  normalizePillVisualizerStyle,
  type CairoContextLike,
  type RgbaColor,
} from '../../src/ui/visualizerEngine.js';

interface RecordedCall {
  op: string;
  args: number[];
}

function createMockCairo(): { cr: CairoContextLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const record =
    (op: string) =>
    (...args: number[]): void => {
      calls.push({ op, args });
    };

  const cr: CairoContextLike = {
    save: record('save'),
    restore: record('restore'),
    setSourceRGBA: record('setSourceRGBA'),
    setLineWidth: record('setLineWidth'),
    setLineCap: record('setLineCap'),
    setLineJoin: record('setLineJoin'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    curveTo: record('curveTo'),
    arc: record('arc'),
    rectangle: record('rectangle'),
    fill: record('fill'),
    stroke: record('stroke'),
    newPath: record('newPath'),
    closePath: record('closePath'),
  };

  return { cr, calls };
}

const ACCENT: RgbaColor = { r: 0.21, g: 0.52, b: 0.89, a: 1 };

describe('normalizePillVisualizerStyle', () => {
  it('accepts all supported visualizer styles', () => {
    const styles: PillVisualizerStyle[] = [
      'bars',
      'dot-matrix',
      'liquid-wave',
      'oscilloscope',
      'pulse-orbit',
      'horizon-dots',
    ];
    for (const style of styles) {
      expect(normalizePillVisualizerStyle(style)).toBe(style);
    }
    expect(PILL_VISUALIZER_STYLES.map((s) => s.value)).toEqual(styles);
  });

  it('falls back to bars for unknown or empty values', () => {
    expect(normalizePillVisualizerStyle(undefined)).toBe('bars');
    expect(normalizePillVisualizerStyle(null)).toBe('bars');
    expect(normalizePillVisualizerStyle('')).toBe('bars');
    expect(normalizePillVisualizerStyle('sparkle-unicorn')).toBe('bars');
  });
});

describe('VisualizerEngine', () => {
  it('clamps non-finite and out-of-range input levels and zero-fills short arrays', () => {
    const engine = new VisualizerEngine();
    engine.setTargetLevels([Number.NaN, Number.POSITIVE_INFINITY, -0.5, 2.5, 0.4]);
    engine.step(0.05);

    const snap = engine.getSnapshot();
    expect(snap.levels).toHaveLength(VISUALIZER_BAR_COUNT);
    for (const level of snap.levels) {
      expect(Number.isFinite(level)).toBe(true);
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(1);
    }
    expect(snap.levels[0]).toBe(0);
    expect(snap.levels[1]).toBe(0);
    expect(snap.levels[2]).toBe(0);
    expect(snap.levels[3]).toBeGreaterThan(0);
    expect(snap.levels[4]).toBeGreaterThan(0);
    expect(snap.levels[15]).toBe(0);
  });

  it('rises smoothly toward target levels and decays peaks and phosphor after silence', () => {
    const engine = new VisualizerEngine();
    const loud = new Array<number>(VISUALIZER_BAR_COUNT).fill(0.9);
    engine.setTargetLevels(loud);
    for (let i = 0; i < 12; i++) {
      engine.step(1 / 60);
    }

    const active = engine.getSnapshot();
    expect(active.energy).toBeGreaterThan(0.5);
    expect(active.peaks[0]).toBeGreaterThan(0.5);
    expect(active.phosphor[0]?.[2]).toBeGreaterThan(0.5);

    engine.setTargetLevels([]);
    for (let i = 0; i < 45; i++) {
      engine.step(1 / 60);
    }

    const quiet = engine.getSnapshot();
    expect(quiet.energy).toBeLessThan(active.energy * 0.2);
    expect(quiet.peaks[0] ?? 0).toBeLessThan(active.peaks[0] ?? 0);
  });

  it('amplifies realistic conversational mic levels while keeping low noise floor calm', () => {
    const engine = new VisualizerEngine();

    // Very low ambient noise should stay quiet.
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.01));
    for (let i = 0; i < 6; i++) {
      engine.step(1 / 60);
    }
    expect(engine.getSnapshot().energy).toBeLessThan(0.05);

    // Typical conversational mic output from meter.rs (~0.12) should drive clear, balanced motion
    // with headroom left for louder speech.
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.12));
    for (let i = 0; i < 10; i++) {
      engine.step(1 / 60);
    }
    const speaking = engine.getSnapshot();
    expect(speaking.energy).toBeGreaterThan(0.28);
    expect(speaking.energy).toBeLessThan(0.6);
    expect(speaking.phosphor[8]?.[1] ?? 0).toBeGreaterThan(0.25);
    expect(speaking.phosphor[8]?.[3] ?? 0).toBeGreaterThan(0.25);

    // Louder emphasis (~0.35) should climb noticeably higher than normal speech.
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.35));
    for (let i = 0; i < 10; i++) {
      engine.step(1 / 60);
    }
    expect(engine.getSnapshot().energy).toBeGreaterThan(0.75);
  });

  it('scales voice impact according to visualizer sensitivity', () => {
    expect(clampVisualizerSensitivity(Number.NaN)).toBe(DEFAULT_VISUALIZER_SENSITIVITY);
    expect(clampVisualizerSensitivity(5)).toBe(MIN_VISUALIZER_SENSITIVITY);
    expect(clampVisualizerSensitivity(500)).toBe(MAX_VISUALIZER_SENSITIVITY);
    expect(clampVisualizerSensitivity(135.4)).toBe(135);

    const runAtSensitivity = (percent: number): number => {
      const engine = new VisualizerEngine();
      engine.setSensitivity(percent);
      engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.12));
      for (let i = 0; i < 10; i++) {
        engine.step(1 / 60);
      }
      return engine.getSnapshot().energy;
    };

    const low = runAtSensitivity(40);
    const normal = runAtSensitivity(100);
    const high = runAtSensitivity(180);

    expect(low).toBeLessThan(normal);
    expect(normal).toBeLessThan(high);
  });

  it('clamps extreme or negative dtSec without producing NaN', () => {
    const engine = new VisualizerEngine();
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.75));
    engine.step(-5);
    engine.step(Number.NaN);
    engine.step(30);

    const snap = engine.getSnapshot();
    expect(Number.isFinite(snap.phase)).toBe(true);
    expect(Number.isFinite(snap.energy)).toBe(true);
    for (const level of snap.levels) {
      expect(Number.isFinite(level)).toBe(true);
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(1);
    }
  });

  it('resets all state back to zero', () => {
    const engine = new VisualizerEngine();
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.8));
    engine.step(0.05);
    engine.reset();

    const snap = engine.getSnapshot();
    expect(snap.energy).toBe(0);
    expect(snap.levels.every((v) => v === 0)).toBe(true);
    expect(snap.peaks.every((v) => v === 0)).toBe(true);
  });
});

describe('generateDemoLevels', () => {
  it('returns 16 finite values in [0, 1] that vary over time', () => {
    const t0 = generateDemoLevels(0.2);
    const t1 = generateDemoLevels(1.35);

    expect(t0).toHaveLength(VISUALIZER_BAR_COUNT);
    expect(t1).toHaveLength(VISUALIZER_BAR_COUNT);
    for (const v of [...t0, ...t1]) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    const diff = t0.reduce((sum, v, idx) => sum + Math.abs(v - (t1[idx] ?? 0)), 0);
    expect(diff).toBeGreaterThan(0.2);
  });
});

describe('drawVisualizer', () => {
  it('draws every style with finite coordinates and balanced save/restore calls', () => {
    const engine = new VisualizerEngine();
    engine.setTargetLevels(generateDemoLevels(0.7));
    for (let i = 0; i < 8; i++) {
      engine.step(1 / 60);
    }
    const snap = engine.getSnapshot();

    for (const option of PILL_VISUALIZER_STYLES) {
      const { cr, calls } = createMockCairo();
      drawVisualizer(cr, VISUALIZER_WIDTH, VISUALIZER_HEIGHT, option.value, snap, ACCENT);

      const paintOps = calls.filter((c) => c.op === 'fill' || c.op === 'stroke');
      expect(paintOps.length, `expected paint ops for ${option.value}`).toBeGreaterThan(0);

      const saves = calls.filter((c) => c.op === 'save').length;
      const restores = calls.filter((c) => c.op === 'restore').length;
      expect(saves, `balanced save/restore for ${option.value}`).toBe(restores);

      for (const call of calls) {
        for (const arg of call.args) {
          expect(Number.isFinite(arg), `non-finite arg in ${option.value}:${call.op}`).toBe(true);
        }
      }
    }
  });

  it('no-ops cleanly when canvas dimensions are non-positive', () => {
    const engine = new VisualizerEngine();
    const snap = engine.getSnapshot();
    const { cr, calls } = createMockCairo();

    drawVisualizer(cr, 0, VISUALIZER_HEIGHT, 'dot-matrix', snap, ACCENT);
    drawVisualizer(cr, VISUALIZER_WIDTH, -4, 'liquid-wave', snap, ACCENT);

    expect(calls).toHaveLength(0);
  });

  it('never passes negative arc radii on tiny positive canvas allocations', () => {
    const engine = new VisualizerEngine();
    engine.setTargetLevels(new Array<number>(VISUALIZER_BAR_COUNT).fill(0.8));
    engine.step(0.05);
    const snap = engine.getSnapshot();

    for (const option of PILL_VISUALIZER_STYLES) {
      const { cr, calls } = createMockCairo();
      drawVisualizer(cr, 4, 4, option.value, snap, ACCENT);

      for (const call of calls) {
        if (call.op === 'arc') {
          const radius = call.args[2] ?? -1;
          expect(radius, `non-negative arc radius for ${option.value}`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});
