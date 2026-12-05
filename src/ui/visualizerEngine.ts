import type { PillVisualizerStyle } from '../core/types.js';

export const VISUALIZER_BAR_COUNT = 16;
export const VISUALIZER_WIDTH = 108;
export const VISUALIZER_HEIGHT = 24;
export const DEFAULT_VISUALIZER_SENSITIVITY = 100;
export const MIN_VISUALIZER_SENSITIVITY = 25;
export const MAX_VISUALIZER_SENSITIVITY = 200;

const DOT_MATRIX_ROWS = 5;
const ORBIT_COUNT = 7;
const MAX_DT_SEC = 0.1;
const NOISE_GATE = 0.02;
const BASE_PEAK_ENVELOPE = 0.38;
const TWO_PI = Math.PI * 2;
const CAIRO_LINE_CAP_ROUND = 1;
const CAIRO_LINE_JOIN_ROUND = 1;

export interface VisualizerStyleOption {
  readonly value: PillVisualizerStyle;
  readonly label: string;
}

export const PILL_VISUALIZER_STYLES: readonly VisualizerStyleOption[] = [
  { value: 'bars', label: 'Classic Bars' },
  { value: 'dot-matrix', label: 'Dot Matrix' },
  { value: 'liquid-wave', label: 'Liquid Wave' },
  { value: 'oscilloscope', label: 'Oscilloscope' },
  { value: 'pulse-orbit', label: 'Pulse Orbit' },
  { value: 'horizon-dots', label: 'Horizon Dots' },
];

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface CairoContextLike {
  save(): void;
  restore(): void;
  setSourceRGBA(r: number, g: number, b: number, a: number): void;
  setLineWidth(width: number): void;
  setLineCap(cap: number): void;
  setLineJoin(join: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  curveTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void;
  arc(xc: number, yc: number, radius: number, angle1: number, angle2: number): void;
  rectangle(x: number, y: number, width: number, height: number): void;
  fill(): void;
  stroke(): void;
  newPath(): void;
  closePath(): void;
}

export interface OrbPulse {
  readonly progress: number;
  readonly strength: number;
}

export interface VisualizerSnapshot {
  readonly levels: readonly number[];
  readonly prevLevels: readonly number[];
  readonly peaks: readonly number[];
  readonly phosphor: readonly (readonly number[])[];
  readonly orbPulses: readonly OrbPulse[];
  readonly energy: number;
  readonly phase: number;
}

export function normalizePillVisualizerStyle(raw: string | null | undefined): PillVisualizerStyle {
  switch (raw) {
    case 'bars':
    case 'dot-matrix':
    case 'liquid-wave':
    case 'oscilloscope':
    case 'pulse-orbit':
    case 'horizon-dots':
      return raw;
    default:
      return 'bars';
  }
}

export function clampVisualizerSensitivity(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_VISUALIZER_SENSITIVITY;
  }
  return Math.max(
    MIN_VISUALIZER_SENSITIVITY,
    Math.min(MAX_VISUALIZER_SENSITIVITY, Math.round(value)),
  );
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function clampDt(dtSec: number): number {
  if (!Number.isFinite(dtSec) || dtSec <= 0) {
    return 0;
  }
  return Math.min(MAX_DT_SEC, dtSec);
}

/**
 * Pure-TS audio visualizer state machine (smoothing, peak hold, phosphor decay, phase clock).
 * Shared by GNOME Shell's St.DrawingArea and Preferences' Gtk.DrawingArea preview.
 */
export class VisualizerEngine {
  private readonly targets = new Array<number>(VISUALIZER_BAR_COUNT).fill(0);
  private readonly levels = new Array<number>(VISUALIZER_BAR_COUNT).fill(0);
  private readonly prevLevels = new Array<number>(VISUALIZER_BAR_COUNT).fill(0);
  private readonly peaks = new Array<number>(VISUALIZER_BAR_COUNT).fill(0);
  private readonly phosphor: number[][] = Array.from({ length: VISUALIZER_BAR_COUNT }, () =>
    new Array<number>(DOT_MATRIX_ROWS).fill(0),
  );
  private readonly orbPrevEnergy = new Array<number>(ORBIT_COUNT).fill(0);
  private readonly orbPulseProgress = new Array<number>(ORBIT_COUNT).fill(1);
  private readonly orbPulseStrength = new Array<number>(ORBIT_COUNT).fill(0);
  private sensitivity = DEFAULT_VISUALIZER_SENSITIVITY;
  private peakEnvelope = BASE_PEAK_ENVELOPE;
  private energy = 0;
  private phase = 0;

  setSensitivity(percent: number): void {
    this.sensitivity = clampVisualizerSensitivity(percent);
  }

  setTargetLevels(bars: readonly number[]): void {
    for (let i = 0; i < VISUALIZER_BAR_COUNT; i++) {
      this.targets[i] = clampUnit(bars[i] ?? 0);
    }
  }

  step(dtSec: number): void {
    const dt = clampDt(dtSec);
    if (dt === 0) {
      return;
    }

    // Track adaptive peak envelope so normal conversational mic levels (~0.08..0.25)
    // drive full, expressive motion while loud peaks still stay well-behaved.
    let rawMax = 0;
    for (let i = 0; i < VISUALIZER_BAR_COUNT; i++) {
      const raw = this.targets[i] ?? 0;
      if (raw > rawMax) {
        rawMax = raw;
      }
    }
    const gatedPeak = Math.max(0, rawMax - NOISE_GATE);
    if (gatedPeak > this.peakEnvelope) {
      const envAttack = 1 - Math.exp(-dt * 8);
      this.peakEnvelope += (gatedPeak - this.peakEnvelope) * envAttack;
    } else {
      const envRelease = 1 - Math.exp(-dt * 0.45);
      this.peakEnvelope += (BASE_PEAK_ENVELOPE - this.peakEnvelope) * envRelease;
    }
    const gainDenom = Math.max(BASE_PEAK_ENVELOPE, this.peakEnvelope);

    const attackAlpha = 1 - Math.exp(-dt * 30);
    const releaseAlpha = 1 - Math.exp(-dt * 12);
    const peakDecay = dt * 0.9;
    const phosphorDecay = Math.exp(-dt * 8);
    const prevBlend = 1 - Math.exp(-dt * 9);

    const sensitivityScale = this.sensitivity / 100;
    let sum = 0;
    for (let i = 0; i < VISUALIZER_BAR_COUNT; i++) {
      const raw = this.targets[i] ?? 0;
      const gated = Math.max(0, raw - NOISE_GATE);
      const boosted = gated <= 0 ? 0 : clampUnit(((gated * sensitivityScale) / gainDenom) ** 0.78);
      const current = this.levels[i] ?? 0;
      const alpha = boosted >= current ? attackAlpha : releaseAlpha;
      const next = clampUnit(current + (boosted - current) * alpha);
      this.prevLevels[i] =
        (this.prevLevels[i] ?? 0) + (current - (this.prevLevels[i] ?? 0)) * prevBlend;
      this.levels[i] = next;
      sum += next;

      const prevPeak = this.peaks[i] ?? 0;
      this.peaks[i] = next >= prevPeak ? next : Math.max(next, prevPeak - peakDecay);

      // Update symmetrical 5-row dot-matrix phosphor brightness.
      const col = this.phosphor[i];
      if (col) {
        const activeHalfSpan = next * 2.45;
        for (let row = 0; row < DOT_MATRIX_ROWS; row++) {
          const distFromCenter = Math.abs(row - 2);
          const lit =
            distFromCenter === 0
              ? next > 0.03
                ? Math.min(1, 0.4 + next * 0.8)
                : 0
              : clampUnit(activeHalfSpan - (distFromCenter - 0.55));
          const decayed = (col[row] ?? 0) * phosphorDecay;
          col[row] = Math.max(lit, decayed);
        }
      }
    }

    const avgEnergy = sum / VISUALIZER_BAR_COUNT;
    const energyAlpha = avgEnergy >= this.energy ? attackAlpha : releaseAlpha;
    this.energy = clampUnit(this.energy + (avgEnergy - this.energy) * energyAlpha);

    // Advance phase slowly at idle and briskly when speaking so voice cadence is vivid.
    this.phase = (this.phase + dt * (1.2 + this.energy * 3.8)) % 10000;

    // Update pulse-orbit transient ripple rings.
    for (let o = 0; o < ORBIT_COUNT; o++) {
      const bandStart = Math.floor((o * VISUALIZER_BAR_COUNT) / ORBIT_COUNT);
      const bandEnd = Math.max(
        bandStart + 1,
        Math.floor(((o + 1) * VISUALIZER_BAR_COUNT) / ORBIT_COUNT),
      );
      let bandSum = 0;
      for (let b = bandStart; b < bandEnd; b++) {
        bandSum += this.levels[b] ?? 0;
      }
      const localEnergy = bandSum / (bandEnd - bandStart);
      const prevOrb = this.orbPrevEnergy[o] ?? 0;
      const risingTransient = localEnergy - prevOrb;
      this.orbPrevEnergy[o] = localEnergy;

      if (localEnergy > 0.28 && risingTransient > 0.038 && (this.orbPulseProgress[o] ?? 1) >= 0.6) {
        this.orbPulseProgress[o] = 0;
        this.orbPulseStrength[o] = Math.min(1, 0.45 + localEnergy * 0.55);
      } else {
        const nextProgress = Math.min(1, (this.orbPulseProgress[o] ?? 1) + dt * 2.1);
        this.orbPulseProgress[o] = nextProgress;
      }
    }
  }

  reset(): void {
    this.targets.fill(0);
    this.levels.fill(0);
    this.prevLevels.fill(0);
    this.peaks.fill(0);
    for (const col of this.phosphor) {
      col.fill(0);
    }
    this.orbPrevEnergy.fill(0);
    this.orbPulseProgress.fill(1);
    this.orbPulseStrength.fill(0);
    this.peakEnvelope = BASE_PEAK_ENVELOPE;
    this.energy = 0;
    this.phase = 0;
  }

  getSnapshot(): VisualizerSnapshot {
    return {
      levels: [...this.levels],
      prevLevels: [...this.prevLevels],
      peaks: [...this.peaks],
      phosphor: this.phosphor.map((col) => [...col]),
      orbPulses: this.orbPulseProgress.map((progress, idx) => ({
        progress,
        strength: this.orbPulseStrength[idx] ?? 0,
      })),
      energy: this.energy,
      phase: this.phase,
    };
  }
}

/**
 * Generates a natural speech-cadence 16-band demo envelope for live Preferences previews.
 */
export function generateDemoLevels(timeSec: number): number[] {
  const t = Number.isFinite(timeSec) ? timeSec : 0;
  // Simulate natural dictation phrasing: clear spoken bursts separated by quiet pauses.
  const phraseCycle = ((t % 3.2) + 3.2) % 3.2;
  const phraseGate = phraseCycle < 2.25 ? Math.sin((phraseCycle / 2.25) * Math.PI) ** 0.5 : 0;
  const syllable = Math.max(0, 0.45 + 0.55 * Math.sin(t * 7.8) * Math.cos(t * 3.1));

  const bars = new Array<number>(VISUALIZER_BAR_COUNT);
  for (let i = 0; i < VISUALIZER_BAR_COUNT; i++) {
    const norm = (i / (VISUALIZER_BAR_COUNT - 1)) * 2 - 1;
    const arch = 1.0 - 0.34 * norm * norm;
    const ripple = 0.52 + 0.3 * Math.sin(t * 6.2 + i * 0.62) + 0.18 * Math.cos(t * 9.6 - i * 0.88);
    bars[i] = clampUnit(phraseGate * syllable * arch * ripple * 0.48);
  }
  return bars;
}

function drawRoundedRect(
  cr: CairoContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.min(radius, w / 2, h / 2);
  cr.newPath();
  cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
  cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
  cr.arc(x + r, y + r, r, Math.PI, (3 * Math.PI) / 2);
  cr.closePath();
}

function drawBars(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  const count = VISUALIZER_BAR_COUNT;
  const gap = 3;
  const barWidth = Math.max(2, (width - gap * (count - 1)) / count);
  const totalWidth = barWidth * count + gap * (count - 1);
  const startX = (width - totalWidth) / 2;
  const minHeight = 2.5;
  const maxHeight = Math.max(minHeight, height - 1.5);
  const midY = height / 2;

  for (let i = 0; i < count; i++) {
    const level = snapshot.levels[i] ?? 0;
    const h = minHeight + level * (maxHeight - minHeight);
    const x = startX + i * (barWidth + gap);
    const y = midY - h / 2;
    const alpha = accent.a * (0.28 + 0.72 * level);

    cr.setSourceRGBA(accent.r, accent.g, accent.b, alpha);
    drawRoundedRect(cr, x, y, barWidth, h, barWidth / 2);
    cr.fill();
  }
}

function drawDotMatrix(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  const cols = VISUALIZER_BAR_COUNT;
  const rows = DOT_MATRIX_ROWS;
  const padX = Math.min(3, width / 4);
  const padY = Math.min(2.5, height / 4);
  const stepX = cols > 1 ? Math.max(0, (width - padX * 2) / (cols - 1)) : 0;
  const stepY = rows > 1 ? Math.max(0, (height - padY * 2) / (rows - 1)) : 0;
  const baseRadius = Math.max(0.1, Math.min(1.55, Math.min(stepX, stepY) * 0.34));

  for (let c = 0; c < cols; c++) {
    const x = padX + c * stepX;
    const colPhosphor = snapshot.phosphor[c];
    const peak = snapshot.peaks[c] ?? 0;
    const peakDist = peak > 0.14 ? Math.min(2, Math.round(peak * 2.1)) : -1;

    for (let r = 0; r < rows; r++) {
      const y = padY + r * stepY;
      const glow = colPhosphor?.[r] ?? 0;
      const distFromCenter = Math.abs(r - 2);
      const isPeakDot = peakDist > 0 && distFromCenter === peakDist;

      // Subtle unlit hardware LED matrix dot.
      if (glow < 0.05 && !isPeakDot) {
        cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.14);
        cr.newPath();
        cr.arc(x, y, baseRadius * 0.85, 0, TWO_PI);
        cr.fill();
        continue;
      }

      const intensity = isPeakDot ? Math.max(glow, 0.72) : glow;
      if (intensity > 0.35) {
        cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * intensity * 0.24);
        cr.newPath();
        cr.arc(x, y, baseRadius * 1.75, 0, TWO_PI);
        cr.fill();
      }

      const radius = baseRadius * (0.9 + 0.28 * intensity);
      cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.25 + 0.75 * intensity));
      cr.newPath();
      cr.arc(x, y, radius, 0, TWO_PI);
      cr.fill();
    }
  }
}

function sampleInterpolatedLevel(levels: readonly number[], u: number): number {
  const maxIdx = VISUALIZER_BAR_COUNT - 1;
  const pos = clampUnit(u) * maxIdx;
  const lo = Math.floor(pos);
  const hi = Math.min(maxIdx, lo + 1);
  const frac = pos - lo;
  return (levels[lo] ?? 0) * (1 - frac) + (levels[hi] ?? 0) * frac;
}

function drawLiquidWave(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  const midY = height / 2;
  const maxAmp = height * 0.48;
  const segments = 36;
  const layers = [
    {
      freq: 1.8,
      speed: 1.0,
      phaseShift: 0,
      ampScale: 1.0,
      strokeAlpha: 0.96,
      fillAlpha: 0.26,
      lineWidth: 1.8,
    },
    {
      freq: 2.6,
      speed: -1.4,
      phaseShift: 1.9,
      ampScale: 0.78,
      strokeAlpha: 0.62,
      fillAlpha: 0.16,
      lineWidth: 1.35,
    },
    {
      freq: 3.5,
      speed: 1.85,
      phaseShift: 3.7,
      ampScale: 0.55,
      strokeAlpha: 0.4,
      fillAlpha: 0.1,
      lineWidth: 1.0,
    },
  ] as const;

  cr.setLineCap(CAIRO_LINE_CAP_ROUND);
  cr.setLineJoin(CAIRO_LINE_JOIN_ROUND);

  for (const layer of layers) {
    const topPts: { x: number; y: number }[] = [];
    const botPts: { x: number; y: number }[] = [];

    for (let s = 0; s <= segments; s++) {
      const u = s / segments;
      const x = u * width;
      const window = Math.sin(u * Math.PI) ** 1.25;
      const localLevel = sampleInterpolatedLevel(snapshot.levels, u);
      const amp =
        (0.03 + localLevel * 0.82 + snapshot.energy * 0.2) * maxAmp * layer.ampScale * window;
      const wave = Math.sin(
        u * TWO_PI * layer.freq + snapshot.phase * layer.speed + layer.phaseShift,
      );
      const y = midY + wave * amp;
      topPts.push({ x, y });
      botPts.push({ x, y: midY - wave * amp * 0.55 });
    }

    // Translucent ribbon body between wave and counter-wave.
    cr.newPath();
    cr.moveTo(topPts[0]!.x, topPts[0]!.y);
    for (let i = 1; i < topPts.length; i++) {
      cr.lineTo(topPts[i]!.x, topPts[i]!.y);
    }
    for (let i = botPts.length - 1; i >= 0; i--) {
      cr.lineTo(botPts[i]!.x, botPts[i]!.y);
    }
    cr.closePath();
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * layer.fillAlpha);
    cr.fill();

    // Crisp leading wave stroke.
    cr.newPath();
    cr.moveTo(topPts[0]!.x, topPts[0]!.y);
    for (let i = 1; i < topPts.length; i++) {
      cr.lineTo(topPts[i]!.x, topPts[i]!.y);
    }
    cr.setLineWidth(layer.lineWidth);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * layer.strokeAlpha);
    cr.stroke();
  }
}

function buildOscilloscopePoints(
  width: number,
  height: number,
  levels: readonly number[],
  phase: number,
): { x: number; y: number }[] {
  const midY = height / 2;
  const maxAmp = height * 0.46;
  const pts: { x: number; y: number }[] = [{ x: 1, y: midY }];
  const innerWidth = Math.max(1, width - 2);

  for (let i = 0; i < VISUALIZER_BAR_COUNT; i++) {
    const u = (i + 0.5) / VISUALIZER_BAR_COUNT;
    const x = 1 + u * innerWidth;
    const window = Math.sin(u * Math.PI) ** 0.65;
    const level = levels[i] ?? 0;
    const carrier =
      Math.sin(i * 1.55 + phase * 3.2) * 0.74 + Math.cos(i * 0.75 - phase * 2.1) * 0.26;
    const amp = (0.025 + level * 0.975) * maxAmp * window;
    const y = midY + carrier * amp;
    pts.push({ x, y });
  }

  pts.push({ x: width - 1, y: midY });
  return pts;
}

function traceSmoothSpline(cr: CairoContextLike, pts: readonly { x: number; y: number }[]): void {
  if (pts.length < 2) {
    return;
  }
  cr.newPath();
  cr.moveTo(pts[0]!.x, pts[0]!.y);

  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;

    cr.curveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
  }
}

function drawOscilloscope(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  cr.setLineCap(CAIRO_LINE_CAP_ROUND);
  cr.setLineJoin(CAIRO_LINE_JOIN_ROUND);

  const echoPts = buildOscilloscopePoints(
    width,
    height,
    snapshot.prevLevels,
    snapshot.phase - 0.55,
  );
  const mainPts = buildOscilloscopePoints(width, height, snapshot.levels, snapshot.phase);

  // Faint trailing echo line.
  traceSmoothSpline(cr, echoPts);
  cr.setLineWidth(1.25);
  cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.32);
  cr.stroke();

  // Soft outer phosphor glow around the primary trace.
  traceSmoothSpline(cr, mainPts);
  cr.setLineWidth(4.0);
  cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.16);
  cr.stroke();

  // Crisp primary studio trace.
  traceSmoothSpline(cr, mainPts);
  cr.setLineWidth(1.75);
  cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.96);
  cr.stroke();
}

function drawPulseOrbit(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  const midY = height / 2;
  const padX = 9;
  const stepX = ORBIT_COUNT > 1 ? (width - padX * 2) / (ORBIT_COUNT - 1) : 0;

  // Whisper-thin axis tether connecting the constellation.
  cr.newPath();
  cr.moveTo(padX, midY);
  cr.lineTo(width - padX, midY);
  cr.setLineWidth(1);
  cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.14);
  cr.stroke();

  for (let o = 0; o < ORBIT_COUNT; o++) {
    const bandStart = Math.floor((o * VISUALIZER_BAR_COUNT) / ORBIT_COUNT);
    const bandEnd = Math.max(
      bandStart + 1,
      Math.floor(((o + 1) * VISUALIZER_BAR_COUNT) / ORBIT_COUNT),
    );
    let localSum = 0;
    for (let b = bandStart; b < bandEnd; b++) {
      localSum += snapshot.levels[b] ?? 0;
    }
    const localEnergy = localSum / (bandEnd - bandStart);

    const x = padX + o * stepX;
    const driftY = Math.sin(snapshot.phase * 1.7 + o * 1.05) * (0.4 + localEnergy * 5.8);
    const y = midY + driftY;
    const radius = 1.7 + localEnergy * 3.8;

    // Expanding halo ripple on speech transients.
    const pulse = snapshot.orbPulses[o];
    if (pulse && pulse.progress < 1 && pulse.strength > 0.05) {
      const rippleRadius = radius + pulse.progress * 7.2;
      const rippleAlpha = (1 - pulse.progress) * pulse.strength * 0.62;
      cr.newPath();
      cr.arc(x, y, rippleRadius, 0, TWO_PI);
      cr.setLineWidth(1.1);
      cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * rippleAlpha);
      cr.stroke();
    }

    // Soft ambient halo.
    cr.newPath();
    cr.arc(x, y, radius * 1.65, 0, TWO_PI);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.1 + localEnergy * 0.18));
    cr.fill();

    // Solid glowing orb core.
    cr.newPath();
    cr.arc(x, y, radius, 0, TWO_PI);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.55 + 0.45 * localEnergy));
    cr.fill();
  }
}

function drawHorizonDots(
  cr: CairoContextLike,
  width: number,
  height: number,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  const count = VISUALIZER_BAR_COUNT;
  const padX = 4;
  const stepX = count > 1 ? (width - padX * 2) / (count - 1) : 0;
  const midY = height / 2;
  const maxOffset = Math.max(2, height * 0.43);

  // Subtle horizon centerline.
  cr.newPath();
  cr.moveTo(padX, midY);
  cr.lineTo(width - padX, midY);
  cr.setLineWidth(1);
  cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * 0.16);
  cr.stroke();

  cr.setLineCap(CAIRO_LINE_CAP_ROUND);

  for (let i = 0; i < count; i++) {
    const x = padX + i * stepX;
    const level = snapshot.levels[i] ?? 0;
    const waveSign = Math.sin(i * 0.62 - snapshot.phase * 2.5);
    const offset = waveSign * (0.4 + level * maxOffset);
    const y = midY + offset;
    const mirrorY = midY - offset * 0.45;
    const dotRadius = 1.3 + level * 1.3;

    // Delicate vertical tether line from centerline to active dot.
    cr.newPath();
    cr.moveTo(x, midY);
    cr.lineTo(x, y);
    cr.setLineWidth(1.1);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.14 + 0.56 * level));
    cr.stroke();

    // Faint mirrored shadow dot.
    cr.newPath();
    cr.arc(x, mirrorY, dotRadius * 0.72, 0, TWO_PI);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.1 + 0.24 * level));
    cr.fill();

    // Crisp foreground crest dot.
    cr.newPath();
    cr.arc(x, y, dotRadius, 0, TWO_PI);
    cr.setSourceRGBA(accent.r, accent.g, accent.b, accent.a * (0.38 + 0.62 * level));
    cr.fill();
  }
}

export function drawVisualizer(
  cr: CairoContextLike,
  width: number,
  height: number,
  style: PillVisualizerStyle,
  snapshot: VisualizerSnapshot,
  accent: RgbaColor,
): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return;
  }

  cr.save();
  try {
    switch (style) {
      case 'bars':
        drawBars(cr, width, height, snapshot, accent);
        break;
      case 'dot-matrix':
        drawDotMatrix(cr, width, height, snapshot, accent);
        break;
      case 'liquid-wave':
        drawLiquidWave(cr, width, height, snapshot, accent);
        break;
      case 'oscilloscope':
        drawOscilloscope(cr, width, height, snapshot, accent);
        break;
      case 'pulse-orbit':
        drawPulseOrbit(cr, width, height, snapshot, accent);
        break;
      case 'horizon-dots':
        drawHorizonDots(cr, width, height, snapshot, accent);
        break;
    }
  } finally {
    cr.restore();
  }
}
