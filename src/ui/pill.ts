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
const DEFAULT_LIVE_PREVIEW_MAX_LINES = 3;
const MIN_LIVE_PREVIEW_LINES = 1;
const MAX_LIVE_PREVIEW_LINES = 6;
const PREVIEW_LINE_HEIGHT_PX = 24;
const PREVIEW_LINE_HEIGHT_FACTOR = '1.5';
const OVERLAY_SHOW_DURATION_MS = 160;
const OVERLAY_HIDE_DURATION_MS = 140;
const OVERLAY_SLIDE_OFFSET_PX = 8;
const BAR_ANIMATION_DURATION_MS = 75;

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
  livePreviewMaxLines?: number;
  onCancel?: () => void;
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

  let inner: string;
  if (escapedCommitted.length === 0) {
    inner = `<span alpha="55%">${escapedDraft}</span>`;
  } else if (escapedDraft.length === 0) {
    inner = escapedCommitted;
  } else {
    inner = `${escapedCommitted} <span alpha="55%">${escapedDraft}</span>`;
  }
  return `<span line_height="${PREVIEW_LINE_HEIGHT_FACTOR}">${inner}</span>`;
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
  private readonly pillBox: St.BoxLayout;
  private readonly icon: St.Icon;
  private readonly barsBox: St.BoxLayout;
  private readonly bars: St.Widget[] = [];
  private readonly smoothedLevels: number[] = new Array<number>(BAR_COUNT).fill(0);
  private readonly statusLabel: St.Label;
  private readonly closeButton: St.Button;
  private readonly onCancel?: () => void;
  private readonly previewBox: St.BoxLayout;
  private readonly previewLabel: St.Label;

  private state: SessionState = 'IDLE';
  private position: PillPosition;
  private livePreviewEnabled: boolean;
  private livePreviewMaxLines: number;
  private lastCommitted = '';
  private lastDraft = '';
  private isShowing = false;

  private errorHideTimerId: number | null = null;
  private pulseTimerId: number | null = null;
  private pulseStep = 0;
  private statusBaseText = '';
  private monitorsChangedId: number | null = null;
  private closeClickedId: number | null = null;
  private destroyed = false;

  constructor(options: FloatingPillOptions = {}) {
    this.position = options.position ?? 'bottom';
    this.livePreviewEnabled = options.livePreviewEnabled ?? true;
    this.livePreviewMaxLines = this.clampPreviewLines(
      options.livePreviewMaxLines ?? DEFAULT_LIVE_PREVIEW_MAX_LINES,
    );
    this.onCancel = options.onCancel;

    this.container = new St.BoxLayout({
      style_class: 'transcriber-overlay',
      vertical: true,
      reactive: false,
      can_focus: false,
      visible: false,
      opacity: 0,
      x_align: Clutter.ActorAlign.CENTER,
    });

    this.pillBox = new St.BoxLayout({
      style_class: 'osd-window transcriber-pill',
      vertical: false,
      reactive: false,
      can_focus: false,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this.icon = new St.Icon({
      icon_name: 'audio-input-microphone-symbolic',
      icon_size: 16,
      style_class: 'transcriber-pill-icon',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this.pillBox.add_child(this.icon);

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
    this.pillBox.add_child(this.barsBox);

    this.statusLabel = new St.Label({
      text: '',
      style_class: 'transcriber-pill-status',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this.statusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this.statusLabel.clutter_text.single_line_mode = true;
    this.pillBox.add_child(this.statusLabel);

    this.closeButton = new St.Button({
      style_class: 'transcriber-pill-close',
      reactive: true,
      can_focus: false,
      y_align: Clutter.ActorAlign.CENTER,
      child: new St.Icon({
        icon_name: 'window-close-symbolic',
        icon_size: 14,
      }),
    });
    this.closeClickedId = this.closeButton.connect('clicked', () => {
      if (this.destroyed) {
        return;
      }
      if (this.state === 'ERROR') {
        this.clearErrorTimer();
        this.hideOverlay();
      } else if (
        this.state === 'RECORDING' ||
        this.state === 'TRANSCRIBING' ||
        this.state === 'POST_PROCESSING'
      ) {
        this.onCancel?.();
      }
    });
    this.pillBox.add_child(this.closeButton);

    this.container.add_child(this.pillBox);

    this.previewBox = new St.BoxLayout({
      style_class: 'osd-window transcriber-preview-card',
      vertical: false,
      x_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });

    this.previewLabel = new St.Label({
      text: '',
      style_class: 'transcriber-pill-preview',
      y_align: Clutter.ActorAlign.START,
    });
    this.previewLabel.clutter_text.ellipsize = Pango.EllipsizeMode.START;
    this.previewLabel.clutter_text.line_wrap = true;
    this.previewLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    this.previewLabel.clutter_text.single_line_mode = false;
    this.previewLabel.clutter_text.use_markup = true;
    this.applyPreviewMaxLinesStyle();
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
      this.hideOverlay();
      return;
    }

    switch (state) {
      case 'RECORDING': {
        this.pillBox.add_style_class_name('transcriber-pill-recording');
        this.icon.icon_name = 'audio-input-microphone-symbolic';
        this.barsBox.show();
        this.statusLabel.hide();
        this.closeButton.show();
        this.resetBars();
        this.clearLivePreview();
        break;
      }
      case 'TRANSCRIBING': {
        this.pillBox.add_style_class_name('transcriber-pill-transcribing');
        this.icon.icon_name = 'emblem-synchronizing-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.show();
        this.closeButton.show();
        this.startStatusPulse(message?.trim() || 'Transcribing');
        break;
      }
      case 'POST_PROCESSING': {
        this.pillBox.add_style_class_name('transcriber-pill-postprocessing');
        this.icon.icon_name = 'document-edit-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.show();
        this.closeButton.show();
        this.startStatusPulse(message?.trim() || 'Refining');
        break;
      }
      case 'OUTPUTTING': {
        this.pillBox.add_style_class_name('transcriber-pill-outputting');
        this.icon.icon_name = 'object-select-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.text = message?.trim() || 'Done';
        this.statusLabel.show();
        this.closeButton.hide();
        break;
      }
      case 'ERROR': {
        this.pillBox.add_style_class_name('transcriber-pill-error');
        this.icon.icon_name = 'dialog-error-symbolic';
        this.barsBox.hide();
        this.previewBox.hide();
        this.statusLabel.text = truncateText(
          message?.trim() || 'Transcription failed',
          MAX_ERROR_MESSAGE_LENGTH,
        );
        this.statusLabel.show();
        this.closeButton.show();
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
        const targetHeight = Math.round(MIN_BAR_HEIGHT + next * heightSpan);
        bar.remove_all_transitions();
        bar.ease({
          height: targetHeight,
          duration: BAR_ANIMATION_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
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

  setLivePreviewMaxLines(maxLines: number): void {
    if (this.destroyed) {
      return;
    }

    this.livePreviewMaxLines = this.clampPreviewLines(maxLines);
    this.applyPreviewMaxLinesStyle();
    if (this.container.visible && this.previewBox.visible) {
      this.reposition();
    }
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
    this.container.remove_all_transitions();
    this.pillBox.remove_all_transitions();
    this.previewBox.remove_all_transitions();
    for (const bar of this.bars) {
      bar.remove_all_transitions();
    }

    if (this.closeClickedId !== null) {
      this.closeButton.disconnect(this.closeClickedId);
      this.closeClickedId = null;
    }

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
        this.hidePreviewCard();
      }
      return;
    }

    const markup = formatPreviewMarkup(this.lastCommitted, this.lastDraft);
    if (markup.length === 0) {
      if (this.previewBox.visible) {
        this.hidePreviewCard();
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

    const wasVisible = this.previewBox.visible;
    const prevY = this.container.y;

    this.previewLabel.clutter_text.set_markup(markup);
    this.previewBox.show();

    if (this.container.visible) {
      this.reposition();
      const deltaY = prevY - this.container.y;

      if (!wasVisible) {
        if (deltaY !== 0) {
          this.pillBox.remove_all_transitions();
          this.pillBox.translation_y = deltaY;
          this.pillBox.ease({
            translationY: 0,
            duration: OVERLAY_SHOW_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
          });
        }
        this.previewBox.remove_all_transitions();
        this.previewBox.opacity = 0;
        this.previewBox.translation_y =
          this.position === 'top' ? -OVERLAY_SLIDE_OFFSET_PX : OVERLAY_SLIDE_OFFSET_PX;
        this.previewBox.ease({
          opacity: 255,
          translationY: 0,
          duration: OVERLAY_SHOW_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
      } else if (deltaY !== 0) {
        this.pillBox.remove_all_transitions();
        this.pillBox.translation_y = deltaY;
        this.pillBox.ease({
          translationY: 0,
          duration: OVERLAY_SHOW_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this.previewBox.remove_all_transitions();
        this.previewBox.translation_y = deltaY;
        this.previewBox.ease({
          translationY: 0,
          duration: OVERLAY_SHOW_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
      }
    }
  }

  private hidePreviewCard(): void {
    const prevY = this.container.y;
    this.previewBox.remove_all_transitions();
    this.previewBox.opacity = 255;
    this.previewBox.translation_y = 0;
    this.previewBox.hide();

    if (this.container.visible) {
      this.reposition();
      const deltaY = prevY - this.container.y;
      if (deltaY !== 0) {
        this.pillBox.remove_all_transitions();
        this.pillBox.translation_y = deltaY;
        this.pillBox.ease({
          translationY: 0,
          duration: OVERLAY_HIDE_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
      }
    }
  }

  private clearLivePreview(): void {
    this.lastCommitted = '';
    this.lastDraft = '';
    this.previewLabel.clutter_text.set_markup('');
    this.pillBox.remove_all_transitions();
    this.pillBox.translation_y = 0;
    this.previewBox.remove_all_transitions();
    this.previewBox.opacity = 255;
    this.previewBox.translation_y = 0;
    this.previewBox.hide();
  }

  private resetBars(): void {
    for (let i = 0; i < BAR_COUNT; i++) {
      this.smoothedLevels[i] = 0;
      const bar = this.bars[i];
      if (bar) {
        bar.remove_all_transitions();
        bar.set_height(MIN_BAR_HEIGHT);
      }
    }
  }

  private clearStateClasses(): void {
    for (const cls of STATE_STYLE_CLASSES) {
      this.pillBox.remove_style_class_name(cls);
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
        this.hideOverlay();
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

  private clampPreviewLines(lines: number): number {
    if (!Number.isFinite(lines)) {
      return DEFAULT_LIVE_PREVIEW_MAX_LINES;
    }
    return Math.max(MIN_LIVE_PREVIEW_LINES, Math.min(MAX_LIVE_PREVIEW_LINES, Math.round(lines)));
  }

  private applyPreviewMaxLinesStyle(): void {
    const maxHeightPx = this.livePreviewMaxLines * PREVIEW_LINE_HEIGHT_PX;
    this.previewLabel.set_style(`max-height: ${maxHeightPx}px;`);
  }

  private showOverlay(): void {
    if (this.destroyed) {
      return;
    }
    this.reposition();
    if (!this.isShowing) {
      this.isShowing = true;
      this.container.remove_all_transitions();
      this.container.opacity = 0;
      this.container.translation_y =
        this.position === 'top' ? -OVERLAY_SLIDE_OFFSET_PX : OVERLAY_SLIDE_OFFSET_PX;
      this.container.show();
      this.container.ease({
        opacity: 255,
        translationY: 0,
        duration: OVERLAY_SHOW_DURATION_MS,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      });
    } else {
      this.container.show();
    }
  }

  private hideOverlay(): void {
    if (this.destroyed || (!this.isShowing && !this.container.visible)) {
      return;
    }
    this.isShowing = false;
    this.container.remove_all_transitions();
    this.container.ease({
      opacity: 0,
      translationY: this.position === 'top' ? -OVERLAY_SLIDE_OFFSET_PX : OVERLAY_SLIDE_OFFSET_PX,
      duration: OVERLAY_HIDE_DURATION_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onComplete: () => {
        if (!this.destroyed && !this.isShowing) {
          this.container.hide();
        }
      },
    });
  }

  private syncVisibilityAndPosition(): void {
    if (this.position === 'hidden' || this.state === 'IDLE') {
      this.hideOverlay();
      return;
    }

    this.showOverlay();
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
