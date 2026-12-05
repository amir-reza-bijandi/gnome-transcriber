/**
 * Pure TypeScript audio ducking fade state machine (zero GJS imports).
 * Computes smooth cubic ease-in-out volume transitions and detects manual
 * user volume adjustments so ducking never clobbers explicit user changes.
 */

export const DUCK_FADE_DURATION_MS = 250;
export const DUCK_TICK_INTERVAL_MS = 16;
export const START_CUE_DUCK_DELAY_MS = 120;
export const MANUAL_OVERRIDE_TOLERANCE = 0.02;
export const DEFAULT_DUCK_VOLUME_PERCENT = 15;

export type DuckingPhase = 'idle' | 'fading_down' | 'ducked' | 'fading_up';

export interface DuckableStreamInfo {
  readonly isEventStream: boolean;
  readonly applicationId: string | null;
  readonly isMuted: boolean;
}

export function shouldDuckStream(stream: DuckableStreamInfo): boolean {
  if (stream.isEventStream || stream.isMuted) {
    return false;
  }
  if (stream.applicationId === 'org.gnome.Shell') {
    return false;
  }
  return true;
}

export function clampDuckVolumePercent(percent: number): number {
  if (!Number.isFinite(percent)) {
    return DEFAULT_DUCK_VOLUME_PERCENT;
  }
  return Math.max(0, Math.min(100, Math.round(percent)));
}

export function easeInOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

export class AudioDuckingStateMachine {
  private phase: DuckingPhase = 'idle';
  private savedVolume: number | null = null;
  private lastAppliedVolume: number | null = null;
  private maxNorm = 0;
  private startVolume = 0;
  private targetVolume = 0;
  private elapsedMs = 0;
  private readonly durationMs: number;

  constructor(durationMs: number = DUCK_FADE_DURATION_MS) {
    this.durationMs = Math.max(1, durationMs);
  }

  getPhase(): DuckingPhase {
    return this.phase;
  }

  isRestoring(): boolean {
    return this.phase === 'fading_up';
  }

  beginDuck(currentVolume: number, maxNorm: number, targetPercent: number): boolean {
    if (
      !Number.isFinite(currentVolume) ||
      !Number.isFinite(maxNorm) ||
      maxNorm <= 0 ||
      currentVolume < 0
    ) {
      return false;
    }

    const clampedPercent = clampDuckVolumePercent(targetPercent);
    const targetVolume = Math.round((clampedPercent / 100) * maxNorm);

    if (currentVolume <= targetVolume) {
      return false;
    }

    if (this.phase === 'fading_up' && this.savedVolume !== null) {
      // Preserve the original pre-duck volume on rapid re-trigger.
      if (this.isManuallyOverridden(currentVolume, maxNorm)) {
        this.savedVolume = currentVolume;
      }
    } else if (this.phase === 'idle' || this.savedVolume === null) {
      this.savedVolume = currentVolume;
    }

    this.maxNorm = maxNorm;
    this.startVolume = currentVolume;
    this.targetVolume = targetVolume;
    this.lastAppliedVolume = currentVolume;
    this.elapsedMs = 0;
    this.phase = 'fading_down';
    return true;
  }

  step(dtMs: number, currentVolume: number): number | null {
    if (this.phase !== 'fading_down' && this.phase !== 'fading_up') {
      return null;
    }

    if (!Number.isFinite(currentVolume) || this.isManuallyOverridden(currentVolume, this.maxNorm)) {
      this.reset();
      return null;
    }

    const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
    this.elapsedMs += safeDt;

    const progress = Math.min(1, this.elapsedMs / this.durationMs);
    const eased = easeInOutCubic(progress);
    const nextVolume =
      progress >= 1
        ? this.targetVolume
        : Math.round(this.startVolume + (this.targetVolume - this.startVolume) * eased);

    this.lastAppliedVolume = nextVolume;

    if (progress >= 1) {
      if (this.phase === 'fading_down') {
        this.phase = 'ducked';
      } else {
        this.reset();
      }
    }

    return nextVolume;
  }

  beginRestore(currentVolume: number, maxNorm: number): boolean {
    if (this.phase === 'idle' || this.savedVolume === null) {
      return false;
    }

    if (
      !Number.isFinite(currentVolume) ||
      !Number.isFinite(maxNorm) ||
      maxNorm <= 0 ||
      this.isManuallyOverridden(currentVolume, maxNorm)
    ) {
      this.reset();
      return false;
    }

    this.maxNorm = maxNorm;
    this.startVolume = currentVolume;
    this.targetVolume = this.savedVolume;
    this.lastAppliedVolume = currentVolume;
    this.elapsedMs = 0;
    this.phase = 'fading_up';
    return true;
  }

  restoreImmediately(currentVolume: number, maxNorm: number): number | null {
    if (this.phase === 'idle' || this.savedVolume === null) {
      this.reset();
      return null;
    }

    const saved = this.savedVolume;
    const overridden =
      !Number.isFinite(currentVolume) ||
      !Number.isFinite(maxNorm) ||
      maxNorm <= 0 ||
      this.isManuallyOverridden(currentVolume, maxNorm);

    this.reset();
    return overridden ? null : saved;
  }

  reset(): void {
    this.phase = 'idle';
    this.savedVolume = null;
    this.lastAppliedVolume = null;
    this.maxNorm = 0;
    this.startVolume = 0;
    this.targetVolume = 0;
    this.elapsedMs = 0;
  }

  private isManuallyOverridden(currentVolume: number, maxNorm: number): boolean {
    if (this.lastAppliedVolume === null || maxNorm <= 0) {
      return false;
    }
    return Math.abs(currentVolume - this.lastAppliedVolume) > maxNorm * MANUAL_OVERRIDE_TOLERANCE;
  }
}
