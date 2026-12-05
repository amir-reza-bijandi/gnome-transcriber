import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { OutputSink } from '../core/stateMachine.js';
import type { OutputMode } from '../core/types.js';
import { resolvePasteShortcut, type PasteShortcut } from './pastePolicy.js';

const DEFAULT_CLIPBOARD_RESTORE_DELAY_MS = 150;
const DIRECT_TYPE_KEY_DELAY_MS = 4;

export interface WaylandOutputSinkOptions {
  settings: Gio.Settings;
  clipboardRestoreDelayMs?: number;
}

interface PendingDelay {
  id: number;
  resolve: (completed: boolean) => void;
}

/**
 * GNOME Shell 50 Wayland transcription output sink.
 * Supports:
 * - `direct-paste`: copies text to St.Clipboard, waits `paste-delay-ms`, synthesizes
 *   Ctrl+V or Ctrl+Shift+V (for terminals) via Clutter.VirtualInputDevice, and optionally
 *   restores the previous clipboard contents when `preserve-clipboard` is false.
 * - `clipboard-only`: writes text to St.Clipboard without synthesizing a paste keystroke.
 * - `direct-type`: commits UTF-8 text via Wayland InputMethod (`Main.inputMethod`) when the
 *   focused client supports text-input, falling back to paced `Clutter.VirtualInputDevice`
 *   keyval injection otherwise.
 */
export class WaylandOutputSink implements OutputSink {
  private readonly settings: Gio.Settings;
  private readonly clipboardRestoreDelayMs: number;
  private readonly pendingDelays = new Set<PendingDelay>();

  private virtualKeyboard: Clutter.VirtualInputDevice | null = null;
  private destroyed = false;

  constructor(options: WaylandOutputSinkOptions) {
    this.settings = options.settings;
    this.clipboardRestoreDelayMs =
      options.clipboardRestoreDelayMs ?? DEFAULT_CLIPBOARD_RESTORE_DELAY_MS;
  }

  async output(text: string): Promise<void> {
    if (this.destroyed || text.length === 0) {
      return;
    }

    const mode = this.getOutputMode();
    if (mode === 'clipboard-only') {
      this.writeClipboard(text);
      return;
    }

    const pasteDelayMs = Math.max(0, this.settings.get_int('paste-delay-ms'));

    if (mode === 'direct-type') {
      await this.outputDirectType(text, pasteDelayMs);
      return;
    }

    await this.outputDirectPaste(text, pasteDelayMs);
  }

  destroy(): void {
    this.destroyed = true;
    for (const pending of [...this.pendingDelays]) {
      GLib.Source.remove(pending.id);
      this.pendingDelays.delete(pending);
      pending.resolve(false);
    }
    this.virtualKeyboard?.run_dispose();
    this.virtualKeyboard = null;
  }

  private getOutputMode(): OutputMode {
    const raw = this.settings.get_string('output-mode');
    if (raw === 'clipboard-only' || raw === 'direct-type') {
      return raw;
    }
    return 'direct-paste';
  }

  private async outputDirectPaste(text: string, pasteDelayMs: number): Promise<void> {
    // Per schema: preserve-clipboard=true keeps transcribed text in clipboard;
    // preserve-clipboard=false restores prior clipboard contents after pasting.
    const preserveClipboard = this.settings.get_boolean('preserve-clipboard');
    const terminalClasses = this.settings.get_strv('terminal-classes');
    const focusedWmClass = Shell.Global.get().display.focus_window?.get_wm_class() ?? null;
    const shortcut = resolvePasteShortcut(focusedWmClass, terminalClasses);

    let previousClipboard: string | null = null;
    if (!preserveClipboard) {
      previousClipboard = await this.readClipboard();
      if (this.destroyed) {
        return;
      }
    }

    this.writeClipboard(text);

    if (pasteDelayMs > 0) {
      const completed = await this.delay(pasteDelayMs);
      if (!completed || this.destroyed) {
        return;
      }
    }

    this.synthesizePaste(shortcut);

    if (!preserveClipboard && previousClipboard !== null) {
      const completed = await this.delay(this.clipboardRestoreDelayMs);
      if (!completed || this.destroyed) {
        return;
      }
      this.writeClipboard(previousClipboard);
    }
  }

  private async outputDirectType(text: string, delayMs: number): Promise<void> {
    if (this.settings.get_boolean('preserve-clipboard')) {
      this.writeClipboard(text);
    }

    if (delayMs > 0) {
      const completed = await this.delay(delayMs);
      if (!completed || this.destroyed) {
        return;
      }
    }

    const inputMethod = Main.inputMethod as
      (Clutter.InputMethod & { currentFocus?: unknown }) | null | undefined;
    if (inputMethod?.currentFocus) {
      inputMethod.commit(text);
      return;
    }

    const keyboard = this.getVirtualKeyboard();
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i++) {
      if (this.destroyed) {
        return;
      }

      const keyval = this.charToKeyval(chars[i]!);
      if (keyval === null) {
        continue;
      }

      const pressTimeUs = GLib.get_monotonic_time();
      keyboard.notify_keyval(pressTimeUs, keyval, Clutter.KeyState.PRESSED);
      keyboard.notify_keyval(pressTimeUs + 1_000, keyval, Clutter.KeyState.RELEASED);

      if (i + 1 < chars.length) {
        const completed = await this.delay(DIRECT_TYPE_KEY_DELAY_MS);
        if (!completed || this.destroyed) {
          return;
        }
      }
    }
  }

  private synthesizePaste(shortcut: PasteShortcut): void {
    const keyboard = this.getVirtualKeyboard();
    const timestampUs = GLib.get_monotonic_time();

    keyboard.notify_keyval(timestampUs, Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
    if (shortcut === 'ctrl-shift-v') {
      keyboard.notify_keyval(timestampUs, Clutter.KEY_Shift_L, Clutter.KeyState.PRESSED);
    }

    keyboard.notify_keyval(timestampUs, Clutter.KEY_v, Clutter.KeyState.PRESSED);
    keyboard.notify_keyval(timestampUs, Clutter.KEY_v, Clutter.KeyState.RELEASED);

    if (shortcut === 'ctrl-shift-v') {
      keyboard.notify_keyval(timestampUs, Clutter.KEY_Shift_L, Clutter.KeyState.RELEASED);
    }
    keyboard.notify_keyval(timestampUs, Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
  }

  private charToKeyval(ch: string): number | null {
    if (ch === '\n' || ch === '\r') {
      return Clutter.KEY_Return;
    }
    if (ch === '\t') {
      return Clutter.KEY_Tab;
    }
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) {
      return null;
    }
    return Clutter.unicode_to_keysym(codePoint);
  }

  private getVirtualKeyboard(): Clutter.VirtualInputDevice {
    if (!this.virtualKeyboard) {
      const seat = Clutter.get_default_backend().get_default_seat();
      this.virtualKeyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    }
    return this.virtualKeyboard;
  }

  private writeClipboard(text: string): void {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
  }

  private readClipboard(): Promise<string | null> {
    return new Promise((resolve) => {
      if (this.destroyed) {
        resolve(null);
        return;
      }
      St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_clipboard, content) => {
        resolve(content ?? null);
      });
    });
  }

  private delay(ms: number): Promise<boolean> {
    if (this.destroyed) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      const pending: PendingDelay = {
        id: 0,
        resolve,
      };
      pending.id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
        this.pendingDelays.delete(pending);
        resolve(true);
        return GLib.SOURCE_REMOVE;
      });
      this.pendingDelays.add(pending);
    });
  }
}
