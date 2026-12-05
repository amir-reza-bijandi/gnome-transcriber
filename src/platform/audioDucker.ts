import GLib from 'gi://GLib';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import { AudioDuckingStateMachine, DUCK_TICK_INTERVAL_MS } from '../core/audioDucking.js';

interface MixerSinkLike {
  volume: number;
  is_muted: boolean;
  push_volume(): void;
}

interface MixerControlLike {
  get_default_sink(): MixerSinkLike | null;
  get_vol_max_norm(): number;
}

/**
 * Smoothly ducks and restores the GNOME Shell default output sink volume
 * during dictation recording using Gvc.MixerControl.
 */
export class AudioDucker {
  private readonly stateMachine = new AudioDuckingStateMachine();
  private delayTimerId: number | null = null;
  private tickTimerId: number | null = null;
  private lastTickUs: number | null = null;
  private restoredCallbacks: Array<() => void> = [];
  private disposed = false;

  duck(targetPercent: number, delayMs = 0): void {
    if (this.disposed) {
      return;
    }

    this.restoredCallbacks = [];
    this.cancelDelayTimer();

    if (delayMs > 0) {
      this.delayTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
        this.delayTimerId = null;
        if (!this.disposed) {
          this.startDuckNow(targetPercent);
        }
        return GLib.SOURCE_REMOVE;
      });
      return;
    }

    this.startDuckNow(targetPercent);
  }

  restore(): void {
    if (this.disposed) {
      return;
    }

    this.cancelDelayTimer();
    this.stopTickTimer();

    const ctx = this.getMixerContext();
    if (!ctx) {
      this.stateMachine.reset();
      return;
    }

    if (this.stateMachine.beginRestore(ctx.sink.volume, ctx.maxNorm)) {
      this.startTickLoop();
    } else {
      this.flushRestoredCallbacks();
    }
  }

  /**
   * Runs `callback` immediately if volume is not currently fading back up,
   * or as soon as the active restore fade completes so sound cues are audible.
   */
  whenRestored(callback: () => void): void {
    if (this.disposed) {
      return;
    }
    if (!this.stateMachine.isRestoring()) {
      callback();
      return;
    }
    this.restoredCallbacks.push(callback);
  }

  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.restoredCallbacks = [];
    this.cancelDelayTimer();
    this.stopTickTimer();

    const ctx = this.getMixerContext();
    if (ctx) {
      const restored = this.stateMachine.restoreImmediately(ctx.sink.volume, ctx.maxNorm);
      if (restored !== null) {
        this.applyVolume(ctx.sink, restored);
      }
    } else {
      this.stateMachine.reset();
    }
  }

  private startDuckNow(targetPercent: number): void {
    this.stopTickTimer();

    const ctx = this.getMixerContext();
    if (!ctx || ctx.sink.is_muted) {
      this.stateMachine.reset();
      return;
    }

    if (this.stateMachine.beginDuck(ctx.sink.volume, ctx.maxNorm, targetPercent)) {
      this.startTickLoop();
    }
  }

  private startTickLoop(): void {
    if (this.tickTimerId !== null || this.disposed) {
      return;
    }

    this.lastTickUs = GLib.get_monotonic_time();
    this.tickTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DUCK_TICK_INTERVAL_MS, () => {
      if (this.disposed) {
        this.tickTimerId = null;
        this.lastTickUs = null;
        return GLib.SOURCE_REMOVE;
      }

      const ctx = this.getMixerContext();
      if (!ctx) {
        const wasRestoring = this.stateMachine.isRestoring();
        this.stateMachine.reset();
        this.tickTimerId = null;
        this.lastTickUs = null;
        if (wasRestoring) {
          this.flushRestoredCallbacks();
        }
        return GLib.SOURCE_REMOVE;
      }

      const nowUs = GLib.get_monotonic_time();
      const prevUs = this.lastTickUs ?? nowUs;
      this.lastTickUs = nowUs;
      const dtMs = Math.max(1, (nowUs - prevUs) / 1000);

      const wasRestoring = this.stateMachine.isRestoring();
      const nextVolume = this.stateMachine.step(dtMs, ctx.sink.volume);
      if (nextVolume === null) {
        this.tickTimerId = null;
        this.lastTickUs = null;
        if (wasRestoring) {
          this.flushRestoredCallbacks();
        }
        return GLib.SOURCE_REMOVE;
      }

      this.applyVolume(ctx.sink, nextVolume);

      const phase = this.stateMachine.getPhase();
      if (phase !== 'fading_down' && phase !== 'fading_up') {
        this.tickTimerId = null;
        this.lastTickUs = null;
        if (wasRestoring) {
          this.flushRestoredCallbacks();
        }
        return GLib.SOURCE_REMOVE;
      }

      return GLib.SOURCE_CONTINUE;
    });
  }

  private getMixerContext(): { sink: MixerSinkLike; maxNorm: number } | null {
    try {
      const control = Volume.getMixerControl() as unknown as MixerControlLike | null;
      if (!control) {
        return null;
      }
      const sink = control.get_default_sink();
      const maxNorm = control.get_vol_max_norm();
      if (!sink || !Number.isFinite(maxNorm) || maxNorm <= 0) {
        return null;
      }
      return { sink, maxNorm };
    } catch (err) {
      console.warn(`[transcriber] AudioDucker mixer unavailable: ${String(err)}`);
      return null;
    }
  }

  private applyVolume(sink: MixerSinkLike, volume: number): void {
    try {
      sink.volume = Math.max(0, Math.round(volume));
      sink.push_volume();
    } catch (err) {
      console.warn(`[transcriber] Failed to push ducked volume: ${String(err)}`);
    }
  }

  private cancelDelayTimer(): void {
    if (this.delayTimerId !== null) {
      GLib.Source.remove(this.delayTimerId);
      this.delayTimerId = null;
    }
  }

  private stopTickTimer(): void {
    if (this.tickTimerId !== null) {
      GLib.Source.remove(this.tickTimerId);
      this.tickTimerId = null;
    }
    this.lastTickUs = null;
  }

  private flushRestoredCallbacks(): void {
    if (this.disposed || this.restoredCallbacks.length === 0) {
      return;
    }
    const callbacks = this.restoredCallbacks;
    this.restoredCallbacks = [];
    for (const cb of callbacks) {
      try {
        cb();
      } catch (err) {
        console.warn(`[transcriber] AudioDucker restored callback failed: ${String(err)}`);
      }
    }
  }
}
