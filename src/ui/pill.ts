import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Animation from 'resource:///org/gnome/shell/ui/animation.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { PillPosition, PillVisualizerStyle, SessionState } from '../core/types.js';
import {
  VISUALIZER_HEIGHT,
  VISUALIZER_WIDTH,
  VisualizerEngine,
  drawVisualizer,
  type CairoContextLike,
  type RgbaColor,
} from './visualizerEngine.js';

const VISUALIZER_FRAME_INTERVAL_MS = 16;
const DEFAULT_ACCENT_COLOR: RgbaColor = {
  r: 53 / 255,
  g: 132 / 255,
  b: 228 / 255,
  a: 1,
};

const PILL_BOTTOM_MARGIN = 56;
const PILL_TOP_MARGIN = 48;
const ERROR_AUTO_HIDE_MS = 3500;
const MAX_ERROR_MESSAGE_LENGTH = 96;
const DEFAULT_LIVE_PREVIEW_MAX_LINES = 3;
const MIN_LIVE_PREVIEW_LINES = 1;
const MAX_LIVE_PREVIEW_LINES = 6;
const PREVIEW_LINE_HEIGHT_PX = 24;
const PREVIEW_LINE_HEIGHT_FACTOR = '1.5';
const OVERLAY_SHOW_DURATION_MS = 160;
const OVERLAY_HIDE_DURATION_MS = 140;
const OVERLAY_SLIDE_OFFSET_PX = 8;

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
  visualizerStyle?: PillVisualizerStyle;
  visualizerSensitivity?: number;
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
  private readonly spinner: Animation.Spinner;
  private readonly visualizerArea: St.DrawingArea;
  private readonly visualizerEngine = new VisualizerEngine();
  private readonly statusLabel: St.Label;
  private readonly closeButton: St.Button;
  private readonly onCancel?: () => void;
  private readonly previewBox: St.BoxLayout;
  private readonly previewLabel: St.Label;

  private state: SessionState = 'IDLE';
  private position: PillPosition;
  private visualizerStyle: PillVisualizerStyle;
  private livePreviewEnabled: boolean;
  private livePreviewMaxLines: number;
  private lastCommitted = '';
  private lastDraft = '';
  private isShowing = false;

  private errorHideTimerId: number | null = null;
  private animationTimerId: number | null = null;
  private lastFrameTimeUs: number | null = null;
  private repaintId: number | null = null;
  private monitorsChangedId: number | null = null;
  private closeClickedId: number | null = null;
  private destroyed = false;

  constructor(options: FloatingPillOptions = {}) {
    this.position = options.position ?? 'bottom';
    this.visualizerStyle = options.visualizerStyle ?? 'bars';
    if (options.visualizerSensitivity !== undefined) {
      this.visualizerEngine.setSensitivity(options.visualizerSensitivity);
    }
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

    this.spinner = new Animation.Spinner(16, {
      animate: false,
      hideOnStop: true,
    });
    this.spinner.y_align = Clutter.ActorAlign.CENTER;
    this.pillBox.add_child(this.spinner);

    this.visualizerArea = new St.DrawingArea({
      style_class: 'transcriber-pill-visualizer',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this.repaintId = this.visualizerArea.connect('repaint', (area: St.DrawingArea) => {
      if (this.destroyed) {
        return;
      }
      const [width, height] = area.get_surface_size();
      const cr = area.get_context() as unknown as CairoContextLike & {
        scale: (sx: number, sy: number) => void;
        $dispose?: () => void;
      };
      try {
        if (width <= 0 || height <= 0) {
          return;
        }
        cr.save();
        try {
          cr.scale(width / VISUALIZER_WIDTH, height / VISUALIZER_HEIGHT);
          drawVisualizer(
            cr,
            VISUALIZER_WIDTH,
            VISUALIZER_HEIGHT,
            this.visualizerStyle,
            this.visualizerEngine.getSnapshot(),
            this.readAccentColor(area),
          );
        } finally {
          cr.restore();
        }
      } finally {
        cr.$dispose?.();
      }
    });
    this.pillBox.add_child(this.visualizerArea);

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
        icon_size: 12,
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

    if (state === 'IDLE' || state === 'OUTPUTTING') {
      this.hideOverlay();
      return;
    }

    this.clearStateClasses();

    switch (state) {
      case 'RECORDING': {
        this.pillBox.add_style_class_name('transcriber-pill-recording');
        this.spinner.stop();
        this.icon.icon_name = 'audio-input-microphone-symbolic';
        this.icon.show();
        this.visualizerArea.show();
        this.statusLabel.hide();
        this.closeButton.show();
        this.resetVisualizer();
        this.clearLivePreview();
        break;
      }
      case 'TRANSCRIBING': {
        this.pillBox.add_style_class_name('transcriber-pill-transcribing');
        this.icon.hide();
        this.spinner.play();
        this.stopAnimationLoop();
        this.visualizerArea.hide();
        this.previewBox.hide();
        this.statusLabel.text = message?.trim() || 'Transcribing';
        this.statusLabel.show();
        this.closeButton.show();
        break;
      }
      case 'POST_PROCESSING': {
        this.pillBox.add_style_class_name('transcriber-pill-postprocessing');
        this.icon.hide();
        this.spinner.play();
        this.stopAnimationLoop();
        this.visualizerArea.hide();
        this.previewBox.hide();
        this.statusLabel.text = message?.trim() || 'Refining';
        this.statusLabel.show();
        this.closeButton.show();
        break;
      }
      case 'ERROR': {
        this.pillBox.add_style_class_name('transcriber-pill-error');
        this.spinner.stop();
        this.icon.icon_name = 'dialog-error-symbolic';
        this.icon.show();
        this.stopAnimationLoop();
        this.visualizerArea.hide();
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

    this.visualizerEngine.setTargetLevels(bars);
  }

  setVisualizerStyle(style: PillVisualizerStyle): void {
    if (this.destroyed) {
      return;
    }

    this.visualizerStyle = style;
    if (this.container.visible && this.state === 'RECORDING') {
      this.visualizerArea.queue_repaint();
    }
  }

  setVisualizerSensitivity(percent: number): void {
    if (this.destroyed) {
      return;
    }

    this.visualizerEngine.setSensitivity(percent);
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
    this.stopAnimationLoop();
    this.spinner.stop();
    this.container.remove_all_transitions();
    this.pillBox.remove_all_transitions();
    this.previewBox.remove_all_transitions();

    if (this.repaintId !== null) {
      this.visualizerArea.disconnect(this.repaintId);
      this.repaintId = null;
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

  private resetVisualizer(): void {
    this.visualizerEngine.reset();
    if (this.visualizerArea.visible) {
      this.visualizerArea.queue_repaint();
    }
  }

  private startAnimationLoop(): void {
    if (this.destroyed || this.animationTimerId !== null) {
      return;
    }
    this.lastFrameTimeUs = GLib.get_monotonic_time();
    this.animationTimerId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      VISUALIZER_FRAME_INTERVAL_MS,
      () => {
        if (
          this.destroyed ||
          this.state !== 'RECORDING' ||
          this.position === 'hidden' ||
          !this.container.visible
        ) {
          this.animationTimerId = null;
          this.lastFrameTimeUs = null;
          return GLib.SOURCE_REMOVE;
        }
        const nowUs = GLib.get_monotonic_time();
        const prevUs = this.lastFrameTimeUs ?? nowUs;
        this.lastFrameTimeUs = nowUs;
        const dtSec = (nowUs - prevUs) / 1_000_000;
        this.visualizerEngine.step(dtSec > 0 ? dtSec : VISUALIZER_FRAME_INTERVAL_MS / 1000);
        this.visualizerArea.queue_repaint();
        return GLib.SOURCE_CONTINUE;
      },
    );
  }

  private stopAnimationLoop(): void {
    if (this.animationTimerId !== null) {
      GLib.Source.remove(this.animationTimerId);
      this.animationTimerId = null;
    }
    this.lastFrameTimeUs = null;
  }

  private readAccentColor(area: St.DrawingArea): RgbaColor {
    try {
      const fg = area.get_theme_node().get_foreground_color();
      if (fg.alpha > 0) {
        return {
          r: fg.red / 255,
          g: fg.green / 255,
          b: fg.blue / 255,
          a: fg.alpha / 255,
        };
      }
    } catch {
      // Fallback to Adwaita blue when theme node is not yet realized.
    }
    return DEFAULT_ACCENT_COLOR;
  }

  private clearStateClasses(): void {
    for (const cls of STATE_STYLE_CLASSES) {
      this.pillBox.remove_style_class_name(cls);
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
    if (!this.isShowing) {
      this.isShowing = true;
      this.container.remove_all_transitions();
      this.container.opacity = 0;
      this.container.translation_y =
        this.position === 'top' ? -OVERLAY_SLIDE_OFFSET_PX : OVERLAY_SLIDE_OFFSET_PX;
      this.container.show();
      this.reposition();
      this.container.ease({
        opacity: 255,
        translationY: 0,
        duration: OVERLAY_SHOW_DURATION_MS,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      });
    } else {
      this.container.show();
      this.reposition();
    }
  }

  private hideOverlay(): void {
    if (this.destroyed) {
      return;
    }
    this.stopAnimationLoop();
    if (!this.isShowing && !this.container.visible) {
      this.spinner.stop();
      this.resetVisualizer();
      this.clearLivePreview();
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
          this.spinner.stop();
          this.resetVisualizer();
          this.clearLivePreview();
        }
      },
    });
  }

  private syncVisibilityAndPosition(): void {
    if (this.position === 'hidden' || this.state === 'IDLE' || this.state === 'OUTPUTTING') {
      this.hideOverlay();
      return;
    }

    this.showOverlay();
    if (this.state === 'RECORDING') {
      this.startAnimationLoop();
      this.visualizerArea.queue_repaint();
    } else {
      this.stopAnimationLoop();
    }
  }

  private reposition(): void {
    const monitor = Main.layoutManager.primaryMonitor;
    if (!monitor || this.position === 'hidden') {
      return;
    }

    this.container.set_width(monitor.width);
    const [, natHeight] = this.container.get_preferred_height(monitor.width);

    const x = monitor.x;
    const y =
      this.position === 'top'
        ? Math.round(monitor.y + PILL_TOP_MARGIN)
        : Math.round(monitor.y + monitor.height - natHeight - PILL_BOTTOM_MARGIN);

    this.container.set_position(x, y);
  }
}
