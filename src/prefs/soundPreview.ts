import Gio from 'gi://Gio';
import { resolveSoundCue } from '../core/soundCues.js';

/**
 * Lightweight async audio preview player for the GTK4 Preferences window.
 * Uses canberra-gtk-play for XDG sound theme names and pw-play/paplay for audio files.
 */
export class SoundPreviewPlayer {
  private activeProcess: Gio.Subprocess | null = null;
  private disposed = false;

  preview(settingValue: string): void {
    if (this.disposed) {
      return;
    }

    const cue = resolveSoundCue(settingValue);
    if (cue.kind === 'none') {
      return;
    }

    this.stopCurrent();

    if (cue.kind === 'theme') {
      this.spawnCommand(['canberra-gtk-play', '-i', cue.themeId]);
      return;
    }

    const file = Gio.File.new_for_path(cue.path);
    if (!file.query_exists(null)) {
      console.warn(`[transcriber] Preview sound file not found: ${cue.path}`);
      return;
    }

    if (!this.spawnCommand(['canberra-gtk-play', '-f', cue.path])) {
      if (!this.spawnCommand(['pw-play', cue.path])) {
        this.spawnCommand(['paplay', cue.path]);
      }
    }
  }

  destroy(): void {
    this.disposed = true;
    this.stopCurrent();
  }

  private spawnCommand(argv: string[]): boolean {
    try {
      const proc = Gio.Subprocess.new(
        argv,
        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
      );
      this.activeProcess = proc;
      proc.wait_async(null, (_source, res) => {
        try {
          proc.wait_finish(res);
        } catch {
          // Process cancelled or exited abnormally; ignore for preview.
        }
        if (this.activeProcess === proc) {
          this.activeProcess = null;
        }
      });
      return true;
    } catch (err) {
      console.warn(`[transcriber] Sound preview command failed (${argv[0]}): ${String(err)}`);
      return false;
    }
  }

  private stopCurrent(): void {
    if (this.activeProcess) {
      try {
        this.activeProcess.force_exit();
      } catch {
        // Ignore already-exited subprocess.
      }
      this.activeProcess = null;
    }
  }
}
