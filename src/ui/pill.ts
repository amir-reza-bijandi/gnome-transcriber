import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { PillPosition, SessionState } from '../core/types.js';

const BAR_COUNT = 16;
const MIN_BAR_HEIGHT = 4;
const MAX_BAR_HEIGHT = 22;
const BAR_SMOOTHING_ALPHA = 0.45;

const PILL_BOTTOM_MARGIN = 56;
const PILL_TOP_MARGIN = 48;
const ERROR_AUTO_HIDE_MS = 3500;
const STATUS_PULSE_INTERVAL_MS = 350;
const MAX_ERROR_MESSAGE_LENGTH = 96;

const STATE_STYLE_CLASSES = [
  'transcriber-pill-recording',
  'transcriber-pill-transcribing',
  'transcriber-pill-postprocessing',
  'transcriber-pill-outputting',
  'transcriber-pill-error',
] as const;

const RTL_CHAR_REGEX =
  /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHAR_REGEX = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]/;

export interface FloatingPillOptions {
  position?: PillPosition;
  livePreviewEnabled?: boolean;
}

/**
 * Detects primary text direction by scanning for the first strong RTL (Persian/Arabic/Hebrew)
 * or LTR (Latin/Greek/Cyrillic) character.
 */
export function detectTextDirection(text: string): 'rtl' | 'ltr' {
  for (const ch of text) {
    if (RTL_CHAR_REGEX.test(ch)) {
      return 'rtl';
    }
    if (LTR_CHAR_REGEX.test(ch)) {
      return 'ltr';
    }
  }
  return 'ltr';
}

function formatPreviewMarkup(committed: string, draft: string): string {
  const cleanCommitted = committed.replace(/\s+/g, ' ').trim();
  const cleanDraft = draft.replace(/\s+/g, ' ').trim();

  if (cleanCommitted.length === 0 && cleanDraft.length === 0) {
    return '';
  }

  const escapedCommitted =
    cleanCommitted.length > 0 ? GLib.markup_escape_text(cleanCommitted, -1) : '';
  const escapedDraft = cleanDraft.length > 0 ? GLib.markup_escape_text(cleanDraft, -1) : '';

  if (escapedCommitted.length === 0) {
    return `<span alpha="55%">${escapedDraft}</span>`;
  }
  if (escapedDraft.length === 0) {
    return escapedCommitted;
  }
  return `${escapedCommitted} <span alpha="55%">${escapedDraft}</span>`;
}

function truncateText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Floating GNOME Shell pill overlay showing recording status, 16-bar voice activity meter,
 * optional live streaming preview (with RTL/LTR detection), and processing/error states.
 */
export class FloatingPill {
  private readonly container: St.BoxLayout;
  private readonly icon: St.Icon;
  private readonly barsBox: St.BoxLayout;
  private readonly bars: St.Widget[] = [];
  private readonly smoothedLevels: number[] = new Array<number>(BAR_COUNT).fill(0);
  private readonly statusLabel: St.Label;
  private readonly previewBox: St.BoxLayout;
  private readonly previewLabel: St.Label;

  private state: SessionState = 'IDLE';
  private position: PillPosition;
  private livePreviewEnabled: boolean;
  private lastCommitted = '';
  private lastDraft = '';

  private errorHideTimerId: number | null = null;
  private pulseTimerId: number | null = null;
  private pulseStep = 0;
  private statusBaseText = '';
  private monitorsChangedId: number | null = null;
  private destroyed = false;

  constructor(options: FloatingPillOptions = {}) {
    this.position = options.position ?? 'bottom';
    this.livePreviewEnabled = options.livePreviewEnabled ?? true;

    this.container = new St.BoxLayout({
      style_class: 'osd-window transcriber-pill',
      vertical: false,
      reactive: false,
      can_focus: false,
      visible: false,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this.icon = new St.Icon({
      icon_name: 'audio-input-microphone-symbolic',
      icon_size: 16,
      style_class: 'transcriber-pill-icon',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this.container.add_child(this.icon);

    this.barsBox = new St.BoxLayout({
      style_class: 'transcriber-pill-bars',
      vertical: false,
      y_align: Clutter.ActorAlign.CENTER,
    });
    for (let i = 0; i < BAR_COUNT; i++) {
      const bar = new St.Widget({
        style_class: 'transcriber-pill-bar',
        y_align: Clutter.ActorAlign.CENTER,
      });
      bar.set_height(MIN_BAR_HEIGHT);
      this.bars.push(bar);
      this.barsBox.add_child(bar);
    }
    this.container.add_child(this.barsBox);

    this.statusLabel = new St.Label({
      text: '',
      style_class: 'transcriber-pill-status',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this.statusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this.statusLabel.clutter_text.single_line_mode = true;
    this.container.add_child(this.statusLabel);

    this.previewBox = new St.BoxLayout({
      style_class: 'transcriber-pill-preview-box',
      vertical: false,
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });

    const divider = new St.Widget({
      style_class: 'transcriber-pill-divider',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this.previewBox.add_child(divider);

    this.previewLabel = new St.Label({
      text: '',
      style_class: 'transcriber-pill-preview',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this.previewLabel.clutter_text.ellipsize = Pango.EllipsizeMode.START;
    this.previewLabel.clutter_text.line_wrap = false;
    this.previewLabel.clutter_text.single_line_mode = true;
    this.previewLabel.clutter_text.use_markup = true;
    this.previewBox.add_child(this.previewLabel);
    this.container.add_child(this.previewBox);

    Main.layoutManager.uiGroup.add_child(this.container);
    this.monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
      if (this.container.visible) {
        this.reposition();
      }
    });
  }

  setState(state: SessionState, message?: string): void {
    if (this.destroyed) {
      return;
    }

    this.state = state;
    this.clearErrorTimer();
    this.clearPulseTimer();
    this.clearStateClasses();

    if (state === 'IDLE') {
      this.resetBars();
      this.clearLivePreview();
      this.container.hide();
      return;
    }

    switch (state) {
      case 'RECORDING': {
        this.container.add_style_class_name('transcriber-pill-recording');
        this.icon.icon_name = 'audio-input-microphone-symbolic';
        this.barsBox.show();
        this.statusLabel.hide();
        this.resetBars();
        this.clearLivePreview();
        break;
      }
      case 'TRANSCRIBING': {
        this.container.add_style_class_name('transcriber-pill-transcribing');
        this.icon.icon_name = 'emblem-synchronizing-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.show();
        this.startStatusPulse(message?.trim() || 'Transcribing');
        break;
      }
      case 'POST_PROCESSING': {
        this.container.add_style_class_name('transcriber-pill-postprocessing');
        this.icon.icon_name = 'document-edit-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.show();
        this.startStatusPulse(message?.trim() || 'Refining');
        break;
      }
      case 'OUTPUTTING': {
        this.container.add_style_class_name('transcriber-pill-outputting');
        this.icon.icon_name = 'object-select-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.text = message?.trim() || 'Done';
        this.statusLabel.show();
        break;
      }
      case 'ERROR': {
        this.container.add_style_class_name('transcriber-pill-error');
        this.icon.icon_name = 'dialog-error-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.text = truncateText(
          message?.trim() || 'Transcription failed',
          MAX_ERROR_MESSAGE_LENGTH,
        );
        this.statusLabel.show();
        this.scheduleErrorAutoHide();
        break;
      }
    }

    this.syncVisibilityAndPosition();
  }

  setLevels(bars: number[]): void {
    if (this.destroyed || this.state !== 'RECORDING') {
      return;
    }

    const heightSpan = MAX_BAR_HEIGHT - MIN_BAR_HEIGHT;
    for (let i = 0; i < BAR_COUNT; i++) {
      const raw = bars[i] ?? 0;
      const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
      const prev = this.smoothedLevels[i] ?? 0;
      const next = prev + (clamped - prev) * BAR_SMOOTHING_ALPHA;
      this.smoothedLevels[i] = next;

      const bar = this.bars[i];
      if (bar) {
        bar.set_height(Math.round(MIN_BAR_HEIGHT + next * heightSpan));
      }
    }
  }

  setLiveText(committed: string, draft: string): void {
    if (this.destroyed) {
      return;
    }

    this.lastCommitted = committed;
    this.lastDraft = draft;
    this.renderLivePreview();
  }

  setLivePreviewEnabled(enabled: boolean): void {
    if (this.destroyed) {
      return;
    }

    this.livePreviewEnabled = enabled;
    this.renderLivePreview();
  }

  setPosition(position: PillPosition): void {
    if (this.destroyed) {
      return;
    }

    this.position = position;
    this.syncVisibilityAndPosition();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    this.clearErrorTimer();
    this.clearPulseTimer();

    if (this.monitorsChangedId !== null) {
      Main.layoutManager.disconnect(this.monitorsChangedId);
      this.monitorsChangedId = null;
    }

    const parent = this.container.get_parent();
    if (parent) {
      parent.remove_child(this.container);
    }
    this.container.destroy();
  }

  private renderLivePreview(): void {
    if (!this.livePreviewEnabled || this.state !== 'RECORDING') {
      if (this.previewBox.visible) {
        this.previewBox.hide();
        if (this.container.visible) {
          this.reposition();
        }
      }
      return;
    }

    const markup = formatPreviewMarkup(this.lastCommitted, this.lastDraft);
    if (markup.length === 0) {
      if (this.previewBox.visible) {
        this.previewBox.hide();
        if (this.container.visible) {
          this.reposition();
        }
      }
      return;
    }

    const direction = detectTextDirection(`${this.lastCommitted} ${this.lastDraft}`);
    if (direction === 'rtl') {
      this.previewLabel.set_text_direction(Clutter.TextDirection.RTL);
      this.previewLabel.clutter_text.set_text_direction(Clutter.TextDirection.RTL);
      this.previewLabel.x_align = Clutter.ActorAlign.END;
      this.previewLabel.remove_style_class_name('transcriber-pill-preview-ltr');
      this.previewLabel.add_style_class_name('transcriber-pill-preview-rtl');
    } else {
      this.previewLabel.set_text_direction(Clutter.TextDirection.LTR);
      this.previewLabel.clutter_text.set_text_direction(Clutter.TextDirection.LTR);
      this.previewLabel.x_align = Clutter.ActorAlign.START;
      this.previewLabel.remove_style_class_name('transcriber-pill-preview-rtl');
      this.previewLabel.add_style_class_name('transcriber-pill-preview-ltr');
    }

    this.previewLabel.clutter_text.set_markup(markup);
    this.previewBox.show();

    if (this.container.visible) {
      this.reposition();
    }
  }

  private clearLivePreview(): void {
    this.lastCommitted = '';
    this.lastDraft = '';
    this.previewLabel.clutter_text.set_markup('');
    this.previewBox.hide();
  }

  private resetBars(): void {
    for (let i = 0; i < BAR_COUNT; i++) {
      this.smoothedLevels[i] = 0;
      const bar = this.bars[i];
      if (bar) {
        bar.set_height(MIN_BAR_HEIGHT);
      }
    }
  }

  private clearStateClasses(): void {
    for (const cls of STATE_STYLE_CLASSES) {
      this.container.remove_style_class_name(cls);
    }
  }

  private startStatusPulse(baseText: string): void {
    this.statusBaseText = baseText;
    this.pulseStep = 1;
    this.statusLabel.text = `${this.statusBaseText}.`;

    this.pulseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STATUS_PULSE_INTERVAL_MS, () => {
      if (this.destroyed) {
        this.pulseTimerId = null;
        return GLib.SOURCE_REMOVE;
      }
      this.pulseStep = (this.pulseStep % 3) + 1;
      this.statusLabel.text = `${this.statusBaseText}${'.'.repeat(this.pulseStep)}`;
      if (this.container.visible) {
        this.reposition();
      }
      return GLib.SOURCE_CONTINUE;
    });
  }

  private clearPulseTimer(): void {
    if (this.pulseTimerId !== null) {
      GLib.Source.remove(this.pulseTimerId);
      this.pulseTimerId = null;
    }
  }

  private scheduleErrorAutoHide(): void {
    this.errorHideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ERROR_AUTO_HIDE_MS, () => {
      this.errorHideTimerId = null;
      if (!this.destroyed && this.state === 'ERROR') {
        this.container.hide();
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  private clearErrorTimer(): void {
    if (this.errorHideTimerId !== null) {
      GLib.Source.remove(this.errorHideTimerId);
      this.errorHideTimerId = null;
    }
  }

  private syncVisibilityAndPosition(): void {
    if (this.position === 'hidden' || this.state === 'IDLE') {
      this.container.hide();
      return;
    }

    this.container.show();
    this.reposition();
  }

  private reposition(): void {
    const monitor = Main.layoutManager.primaryMonitor;
    if (!monitor || this.position === 'hidden') {
      return;
    }

    const [, natWidth] = this.container.get_preferred_width(-1);
    const [, natHeight] = this.container.get_preferred_height(natWidth);

    const x = Math.round(monitor.x + (monitor.width - natWidth) / 2);
    const y =
      this.position === 'top'
        ? Math.round(monitor.y + PILL_TOP_MARGIN)
        : Math.round(monitor.y + monitor.height - natHeight - PILL_BOTTOM_MARGIN);

    this.container.set_position(x, y);
  }
}
