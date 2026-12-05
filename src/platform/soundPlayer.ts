import Gio from 'gi://Gio';
import { isSupportedCustomSoundFile, resolveSoundCue } from '../core/soundCues.js';

interface MetaSoundPlayerLike {
  play_from_theme?(name: string, description: string, cancellable: Gio.Cancellable | null): void;
  play_from_file?(file: Gio.File, description: string, cancellable: Gio.Cancellable | null): void;
}

/**
 * Native GNOME Shell sound cue player backed by global.display.get_sound_player().
 */
export class ShellSoundPlayer {
  play(settingValue: string, description: string): boolean {
    const cue = resolveSoundCue(settingValue);
    if (cue.kind === 'none') {
      return false;
    }

    const player = this.getSoundPlayer();
    if (!player) {
      return false;
    }

    try {
      if (cue.kind === 'theme') {
        if (typeof player.play_from_theme !== 'function') {
          return false;
        }
        player.play_from_theme(cue.themeId, description, null);
        return true;
      }

      if (typeof player.play_from_file !== 'function') {
        return false;
      }
      if (!isSupportedCustomSoundFile(cue.path)) {
        console.warn(`[transcriber] Unsupported sound cue format (expected OGG/WAV): ${cue.path}`);
        return false;
      }
      const file = Gio.File.new_for_path(cue.path);
      if (!file.query_exists(null)) {
        console.warn(`[transcriber] Sound cue file not found: ${cue.path}`);
        return false;
      }
      player.play_from_file(file, description, null);
      return true;
    } catch (err) {
      console.warn(`[transcriber] Failed to play sound cue "${settingValue}": ${String(err)}`);
      return false;
    }
  }

  private getSoundPlayer(): MetaSoundPlayerLike | null {
    try {
      const shellGlobal = (
        globalThis as {
          global?: { display?: { get_sound_player?: () => MetaSoundPlayerLike | null } };
        }
      ).global;
      const display = shellGlobal?.display;
      return typeof display?.get_sound_player === 'function' ? display.get_sound_player() : null;
    } catch {
      return null;
    }
  }
}
