import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { ActivationMode, SessionState } from '../core/types.js';
import { HoldGuard, type HoldTimerAdapter } from './holdGuard.js';

export { HoldGuard, type HoldGuardOptions, type HoldTimerAdapter } from './holdGuard.js';

const RECORD_HOTKEY = 'record-hotkey';
const TOGGLE_POSTPROCESS_HOTKEY = 'toggle-postprocess-hotkey';
const TOGGLE_TRANSLATE_HOTKEY = 'toggle-translate-hotkey';
const CYCLE_PRESET_HOTKEY = 'cycle-preset-hotkey';
const CYCLE_PROVIDER_PRESET_HOTKEY = 'cycle-provider-preset-hotkey';
const CANCEL_HOTKEY = 'cancel-hotkey';

export interface HotkeyManagerOptions {
  settings: Gio.Settings;
  getState: () => SessionState;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onCancel: () => void;
  onTogglePostProcess?: () => void;
  onToggleTranslate?: () => void;
  onCyclePreset?: () => void;
  onCycleProviderPreset?: () => void;
}

const GLIB_TIMERS: HoldTimerAdapter = {
  setTimeout: (callback, delayMs) =>
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(delayMs)), () => {
      callback();
      return GLib.SOURCE_REMOVE;
    }),
  clearTimeout: (id) => {
    GLib.Source.remove(id);
  },
};

/**
 * Manages GNOME Shell keybindings for dictation (Toggle & Push-to-Talk hold mode).
 * Uses a temporary Main.pushModal grab during Push-to-Talk so Wayland reliably delivers
 * KEY_RELEASE and Escape events, backed by HoldGuard for guaranteed modal cleanup.
 */
export class HotkeyManager {
  private readonly settings: Gio.Settings;
  private readonly getState: () => SessionState;
  private readonly onStartRecording: () => void;
  private readonly onStopRecording: () => void;
  private readonly onCancel: () => void;
  private readonly onTogglePostProcess?: () => void;
  private readonly onToggleTranslate?: () => void;
  private readonly onCyclePreset?: () => void;
  private readonly onCycleProviderPreset?: () => void;
  private readonly holdGuard: HoldGuard;

  private enabled = false;
  private cancelBindingActive = false;
  private toggleSafetyTimerId: number | null = null;

  private modalActor: Clutter.Actor | null = null;
  private modalGrab: Clutter.Grab | null = null;
  private capturedEventSignalId: number | null = null;

  constructor(options: HotkeyManagerOptions) {
    this.settings = options.settings;
    this.getState = options.getState;
    this.onStartRecording = options.onStartRecording;
    this.onStopRecording = options.onStopRecording;
    this.onCancel = options.onCancel;
    this.onTogglePostProcess = options.onTogglePostProcess;
    this.onToggleTranslate = options.onToggleTranslate;
    this.onCyclePreset = options.onCyclePreset;
    this.onCycleProviderPreset = options.onCycleProviderPreset;

    this.holdGuard = new HoldGuard({
      acquireModal: () => this.acquireModal(),
      releaseModal: () => this.releaseModal(),
      onStart: () => this.onStartRecording(),
      onStop: () => this.onStopRecording(),
      onCancel: () => this.onCancel(),
      maxDurationMs: () => this.getMaxRecordingMs(),
      timers: GLIB_TIMERS,
    });
  }

  enable(): void {
    if (this.enabled) {
      return;
    }
    this.enabled = true;

    const flags = Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;
    const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;

    Main.wm.addKeybinding(RECORD_HOTKEY, this.settings, flags, modes, () => {
      this.handleTrigger();
    });

    Main.wm.addKeybinding(TOGGLE_POSTPROCESS_HOTKEY, this.settings, flags, modes, () => {
      this.onTogglePostProcess?.();
    });

    Main.wm.addKeybinding(TOGGLE_TRANSLATE_HOTKEY, this.settings, flags, modes, () => {
      this.onToggleTranslate?.();
    });

    Main.wm.addKeybinding(CYCLE_PRESET_HOTKEY, this.settings, flags, modes, () => {
      this.onCyclePreset?.();
    });

    Main.wm.addKeybinding(CYCLE_PROVIDER_PRESET_HOTKEY, this.settings, flags, modes, () => {
      this.onCycleProviderPreset?.();
    });
  }

  /**
   * Synchronizes dynamic cancel keybinding and safety timers with session state transitions.
   */
  onSessionStateChanged(state: SessionState): void {
    if (!this.enabled) {
      return;
    }

    if (state !== 'RECORDING') {
      this.clearToggleSafetyTimer();
      if (this.holdGuard.isActive()) {
        this.holdGuard.releaseOnly();
      }
    }

    if (state === 'IDLE') {
      this.removeCancelBinding();
    } else {
      this.ensureCancelBinding();
    }
  }

  destroy(): void {
    this.clearToggleSafetyTimer();
    this.holdGuard.destroy();
    this.releaseModal();
    this.removeCancelBinding();

    if (this.enabled) {
      this.enabled = false;
      Main.wm.removeKeybinding(RECORD_HOTKEY);
      Main.wm.removeKeybinding(TOGGLE_POSTPROCESS_HOTKEY);
      Main.wm.removeKeybinding(TOGGLE_TRANSLATE_HOTKEY);
      Main.wm.removeKeybinding(CYCLE_PRESET_HOTKEY);
      Main.wm.removeKeybinding(CYCLE_PROVIDER_PRESET_HOTKEY);
    }
  }

  private handleTrigger(): void {
    if (!this.enabled) {
      return;
    }

    const state = this.getState();

    if (state === 'TRANSCRIBING' || state === 'POST_PROCESSING') {
      this.onCancel();
      return;
    }

    const mode = this.getActivationMode();

    if (mode === 'hold') {
      if (state === 'IDLE') {
        this.holdGuard.begin();
      } else if (state === 'RECORDING') {
        if (this.holdGuard.isActive()) {
          this.holdGuard.handleKeyRelease();
        } else {
          this.clearToggleSafetyTimer();
          this.onStopRecording();
        }
      }
      return;
    }

    // Toggle mode
    if (state === 'IDLE') {
      this.armToggleSafetyTimer();
      this.onStartRecording();
    } else if (state === 'RECORDING') {
      this.clearToggleSafetyTimer();
      this.onStopRecording();
    }
  }

  private getActivationMode(): ActivationMode {
    const raw = this.settings.get_string('activation-mode');
    return raw === 'toggle' ? 'toggle' : 'hold';
  }

  private getMaxRecordingMs(): number {
    const seconds = this.settings.get_int('max-recording-seconds');
    return Math.max(10, seconds) * 1_000;
  }

  private armToggleSafetyTimer(): void {
    this.clearToggleSafetyTimer();
    const timeoutMs = this.getMaxRecordingMs();
    this.toggleSafetyTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
      this.toggleSafetyTimerId = null;
      if (this.enabled && this.getState() === 'RECORDING') {
        this.onStopRecording();
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  private clearToggleSafetyTimer(): void {
    if (this.toggleSafetyTimerId !== null) {
      GLib.Source.remove(this.toggleSafetyTimerId);
      this.toggleSafetyTimerId = null;
    }
  }

  private ensureCancelBinding(): void {
    if (this.cancelBindingActive || !this.enabled) {
      return;
    }
    this.cancelBindingActive = true;
    Main.wm.addKeybinding(
      CANCEL_HOTKEY,
      this.settings,
      Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
      Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
      () => {
        if (this.holdGuard.isActive()) {
          this.holdGuard.handleCancel();
        } else if (this.getState() !== 'IDLE') {
          this.clearToggleSafetyTimer();
          this.onCancel();
        }
      },
    );
  }

  private removeCancelBinding(): void {
    if (!this.cancelBindingActive) {
      return;
    }
    this.cancelBindingActive = false;
    Main.wm.removeKeybinding(CANCEL_HOTKEY);
  }

  private acquireModal(): boolean {
    if (this.modalGrab !== null) {
      return true;
    }

    const actor = new Clutter.Actor({
      reactive: true,
      width: 0,
      height: 0,
    });
    Main.uiGroup.add_child(actor);

    let grab: Clutter.Grab | null = null;
    try {
      grab = Main.pushModal(actor, { actionMode: Shell.ActionMode.NONE });
    } catch {
      grab = null;
    }

    if (!grab) {
      Main.uiGroup.remove_child(actor);
      actor.destroy();
      return false;
    }

    this.modalActor = actor;
    this.modalGrab = grab;

    // Assign stage key focus so Wayland key events are delivered to the modal actor.
    actor.grab_key_focus();

    this.capturedEventSignalId = actor.connect('captured-event', (_actor, event: Clutter.Event) => {
      const eventType = event.type();
      if (eventType === Clutter.EventType.KEY_PRESS) {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
          this.holdGuard.handleCancel();
        }
        return Clutter.EVENT_STOP;
      }
      if (eventType === Clutter.EventType.KEY_RELEASE) {
        this.holdGuard.handleKeyRelease();
        return Clutter.EVENT_STOP;
      }
      return Clutter.EVENT_PROPAGATE;
    });

    return true;
  }

  private releaseModal(): void {
    const actor = this.modalActor;
    const grab = this.modalGrab;
    this.modalActor = null;
    this.modalGrab = null;

    if (actor) {
      if (this.capturedEventSignalId !== null) {
        actor.disconnect(this.capturedEventSignalId);
        this.capturedEventSignalId = null;
      }
    } else {
      this.capturedEventSignalId = null;
    }

    if (grab) {
      try {
        Main.popModal(grab);
      } catch {
        // Ignore if Shell already popped the modal during overview/session teardown.
      }
    }

    if (actor) {
      const parent = actor.get_parent();
      if (parent) {
        parent.remove_child(actor);
      }
      actor.destroy();
    }
  }
}
