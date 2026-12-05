import GLib from 'gi://GLib';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {
  AudioDuckingStateMachine,
  DUCK_TICK_INTERVAL_MS,
  shouldDuckStream,
} from '../core/audioDucking.js';

interface MixerStreamLike {
  readonly id: number;
  volume: number;
  is_muted: boolean;
  is_event_stream?: boolean;
  application_id?: string | null;
  push_volume(): void;
}

interface MixerControlLike {
  get_sink_inputs(): MixerStreamLike[];
  lookup_stream_id(id: number): MixerStreamLike | null;
  get_vol_max_norm(): number;
  connect(signal: string, callback: (control: unknown, id: number) => void): number;
  disconnect(id: number): void;
}

/**
 * Smoothly ducks and restores individual application playback streams
 * (Gvc.MixerSinkInput) during dictation recording, leaving GNOME Shell
 * event sound cues untouched at full volume.
 */
export class AudioDucker {
  private readonly streamMachines = new Map<number, AudioDuckingStateMachine>();
  private duckingActive = false;
  private activeTargetPercent = 15;
  private tickTimerId: number | null = null;
  private lastTickUs: number | null = null;
  private streamAddedSignalId: number | null = null;
  private connectedControl: MixerControlLike | null = null;
  private disposed = false;

  duck(targetPercent: number): void {
    if (this.disposed) {
      return;
    }

    this.duckingActive = true;
    this.activeTargetPercent = targetPercent;

    const ctx = this.getMixerContext();
    if (!ctx) {
      return;
    }

    this.connectStreamAdded(ctx.control);

    let anyActive = false;
    for (const stream of ctx.control.get_sink_inputs()) {
      if (this.duckStream(stream, ctx.maxNorm, targetPercent)) {
        anyActive = true;
      }
    }

    if (anyActive) {
      this.startTickLoop();
    }
  }

  restore(): void {
    if (this.disposed) {
      return;
    }

    this.duckingActive = false;
    this.disconnectStreamAdded();
    this.stopTickTimer();

    if (this.streamMachines.size === 0) {
      return;
    }

    const ctx = this.getMixerContext();
    if (!ctx) {
      this.streamMachines.clear();
      return;
    }

    let anyRestoring = false;
    for (const [id, sm] of [...this.streamMachines.entries()]) {
      const stream = ctx.control.lookup_stream_id(id);
      if (!stream) {
        this.streamMachines.delete(id);
        continue;
      }
      if (sm.beginRestore(stream.volume, ctx.maxNorm)) {
        anyRestoring = true;
      } else {
        this.streamMachines.delete(id);
      }
    }

    if (anyRestoring) {
      this.startTickLoop();
    }
  }

  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.duckingActive = false;
    this.disconnectStreamAdded();
    this.stopTickTimer();

    const ctx = this.getMixerContext();
    if (ctx) {
      for (const [id, sm] of this.streamMachines.entries()) {
        const stream = ctx.control.lookup_stream_id(id);
        if (!stream) {
          continue;
        }
        const restored = sm.restoreImmediately(stream.volume, ctx.maxNorm);
        if (restored !== null) {
          this.applyVolume(stream, restored);
        }
      }
    }
    this.streamMachines.clear();
  }

  private duckStream(stream: MixerStreamLike, maxNorm: number, targetPercent: number): boolean {
    if (
      !shouldDuckStream({
        isEventStream: Boolean(stream.is_event_stream),
        applicationId: stream.application_id ?? null,
        isMuted: Boolean(stream.is_muted),
      })
    ) {
      return false;
    }

    let sm = this.streamMachines.get(stream.id);
    if (!sm) {
      sm = new AudioDuckingStateMachine();
    }

    if (sm.beginDuck(stream.volume, maxNorm, targetPercent)) {
      this.streamMachines.set(stream.id, sm);
      return true;
    }

    if (sm.getPhase() === 'idle') {
      this.streamMachines.delete(stream.id);
    }
    return false;
  }

  private connectStreamAdded(control: MixerControlLike): void {
    if (this.streamAddedSignalId !== null) {
      return;
    }
    try {
      this.connectedControl = control;
      this.streamAddedSignalId = control.connect('stream-added', (_ctrl, id) => {
        if (this.disposed || !this.duckingActive) {
          return;
        }
        const ctx = this.getMixerContext();
        if (!ctx) {
          return;
        }
        const added = ctx.control.get_sink_inputs().find((s) => s.id === id);
        if (added && this.duckStream(added, ctx.maxNorm, this.activeTargetPercent)) {
          this.startTickLoop();
        }
      });
    } catch (err) {
      this.connectedControl = null;
      this.streamAddedSignalId = null;
      console.warn(`[transcriber] AudioDucker failed to watch stream-added: ${String(err)}`);
    }
  }

  private disconnectStreamAdded(): void {
    if (this.streamAddedSignalId !== null && this.connectedControl) {
      try {
        this.connectedControl.disconnect(this.streamAddedSignalId);
      } catch {
        // Ignore if control was already torn down.
      }
    }
    this.streamAddedSignalId = null;
    this.connectedControl = null;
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
        this.streamMachines.clear();
        this.tickTimerId = null;
        this.lastTickUs = null;
        return GLib.SOURCE_REMOVE;
      }

      const nowUs = GLib.get_monotonic_time();
      const prevUs = this.lastTickUs ?? nowUs;
      this.lastTickUs = nowUs;
      const dtMs = Math.max(1, (nowUs - prevUs) / 1000);

      let anyAnimating = false;
      for (const [id, sm] of [...this.streamMachines.entries()]) {
        const phaseBefore = sm.getPhase();
        if (phaseBefore !== 'fading_down' && phaseBefore !== 'fading_up') {
          continue;
        }

        const stream = ctx.control.lookup_stream_id(id);
        if (!stream) {
          this.streamMachines.delete(id);
          continue;
        }

        const nextVolume = sm.step(dtMs, stream.volume);
        if (nextVolume !== null) {
          this.applyVolume(stream, nextVolume);
        }

        const phaseAfter = sm.getPhase();
        if (phaseAfter === 'idle') {
          this.streamMachines.delete(id);
        } else if (phaseAfter === 'fading_down' || phaseAfter === 'fading_up') {
          anyAnimating = true;
        }
      }

      if (!anyAnimating) {
        this.tickTimerId = null;
        this.lastTickUs = null;
        return GLib.SOURCE_REMOVE;
      }

      return GLib.SOURCE_CONTINUE;
    });
  }

  private getMixerContext(): { control: MixerControlLike; maxNorm: number } | null {
    try {
      const control = Volume.getMixerControl() as unknown as MixerControlLike | null;
      if (!control) {
        return null;
      }
      const maxNorm = control.get_vol_max_norm();
      if (!Number.isFinite(maxNorm) || maxNorm <= 0) {
        return null;
      }
      return { control, maxNorm };
    } catch (err) {
      console.warn(`[transcriber] AudioDucker mixer unavailable: ${String(err)}`);
      return null;
    }
  }

  private applyVolume(stream: MixerStreamLike, volume: number): void {
    try {
      stream.volume = Math.max(0, Math.round(volume));
      stream.push_volume();
    } catch (err) {
      console.warn(`[transcriber] Failed to push ducked stream volume: ${String(err)}`);
    }
  }

  private stopTickTimer(): void {
    if (this.tickTimerId !== null) {
      GLib.Source.remove(this.tickTimerId);
      this.tickTimerId = null;
    }
    this.lastTickUs = null;
  }
}
