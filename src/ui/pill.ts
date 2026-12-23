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
import { PreviewViewport } from './previewViewport.js';
import { TextReveal, type RevealSegment } from '../core/textReveal.js';

const VISUALIZER_FRAME_INTERVAL_MS = 16;
const DEFAULT_ACCENT_COLOR: RgbaColor = {
  r: 53 / 255,
  g: 132 / 255,
  b: 228 / 255,
  a: 1,
};

const PILL_BOTTOM_MARGIN = 56;
const PILL_TOP_MARGIN = 48;
const DEFAULT_LIVE_PREVIEW_MAX_LINES = 4;
const MIN_LIVE_PREVIEW_LINES = 1;
const MAX_LIVE_PREVIEW_LINES = 6;
const DEFAULT_LIVE_PREVIEW_LINE_HEIGHT = 1.5;
const DRAFT_ALPHA_PERCENT = 55;
const OVERLAY_SHOW_DURATION_MS = 160;
const OVERLAY_HIDE_DURATION_MS = 140;
const OVERLAY_SLIDE_OFFSET_PX = 8;
const STAGE_SWITCH_DURATION_MS = 140;
const STAGE_SLIDE_OFFSET_PX = 6;

const STATE_STYLE_CLASSES = [
  'transcriber-pill-recording',
  'transcriber-pill-transcribing',
  'transcriber-pill-postprocessing',
  'transcriber-pill-outputting',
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
  /** Pango font description; empty keeps the system interface font. */
  livePreviewFont?: string;
  livePreviewLineHeight?: number;
  livePreviewTypewriter?: boolean;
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

function formatPreviewMarkup(segments: RevealSegment[], font: string, lineHeight: number): string {
  if (segments.length === 0) {
    return '';
  }

  const inner = segments
    .map(({ text, opacity, draft }) => {
      const escaped = GLib.markup_escape_text(text, -1);
      const percent = Math.round(opacity * (draft ? DRAFT_ALPHA_PERCENT : 100));
      if (percent === 100) {
        return escaped;
      }
      // Pango rejects an alpha of zero, so hidden text gets the smallest value instead.
      return `<span alpha="${percent === 0 ? '1' : `${percent}%`}">${escaped}</span>`;
    })
    .join('');
  const fontAttribute = font.length > 0 ? ` font_desc="${GLib.markup_escape_text(font, -1)}"` : '';
  // Values above 1024 are absolute Pango units, so fallback fonts cannot stretch a line.
  return `<span line_height="${lineHeight}"${fontAttribute}>${inner}</span>`;
}

/**
 * Floating GNOME Shell pill overlay showing recording status, voice activity meter,
 * optional live streaming preview (with RTL/LTR detection), and processing states.
 */
export class FloatingPill {
  private readonly container: St.BoxLayout;
  private readonly pillBox: St.BoxLayout;
  private readonly leadingSlot: St.Widget;
  private readonly contentSlot: St.Widget;
  private readonly icon: St.Icon;
  private readonly spinner: Animation.Spinner;
  private readonly visualizerArea: St.DrawingArea;
  private readonly visualizerEngine = new VisualizerEngine();
  private readonly statusLabels: [St.Label, St.Label];
  private readonly closeButton: St.Button;
  private readonly onCancel?: () => void;
  private readonly previewBox: St.BoxLayout;
  private readonly previewLabel: St.Label;
  private readonly previewViewport: InstanceType<typeof PreviewViewport>;

  private state: SessionState = 'IDLE';
  private position: PillPosition;
  private visualizerStyle: PillVisualizerStyle;
  private livePreviewEnabled: boolean;
  private livePreviewMaxLines: number;
  private livePreviewFont: string;
  private livePreviewLineHeight: number;
  private livePreviewTypewriter: boolean;
  private lastCommitted = '';
  private lastDraft = '';
  private readonly textReveal = new TextReveal();
  private isRevealPending = false;
  private previewLineHeight = 0;
  private previewMarkup = '';
  private isShowing = false;
  private isPreviewHiding = false;
  private activeLeadingActor: Clutter.Actor | null = null;
  private activeContentActor: Clutter.Actor | null = null;
  private activeStatusIndex: 0 | 1 = 0;

  private animationTimerId: number | null = null;
  private lastFrameTimeUs: number | null = null;
  private repaintId: number | null = null;
  private monitorsChangedId: number | null = null;
  private closeClickedId: number | null = null;
  private destroyed = false;

  constructor(options: FloatingPillOptions = {}) {
    this.position = options.position ?? 'top';
    this.visualizerStyle = options.visualizerStyle ?? 'bars';
    if (options.visualizerSensitivity !== undefined) {
      this.visualizerEngine.setSensitivity(options.visualizerSensitivity);
    }
    this.livePreviewEnabled = options.livePreviewEnabled ?? true;
    this.livePreviewMaxLines = this.clampPreviewLines(
      options.livePreviewMaxLines ?? DEFAULT_LIVE_PREVIEW_MAX_LINES,
    );
    this.livePreviewFont = options.livePreviewFont ?? '';
    this.livePreviewLineHeight = options.livePreviewLineHeight ?? DEFAULT_LIVE_PREVIEW_LINE_HEIGHT;
    this.livePreviewTypewriter = options.livePreviewTypewriter ?? false;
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
      style_class: 'popup-menu-content transcriber-pill',
      vertical: false,
      reactive: false,
      can_focus: false,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this.leadingSlot = new St.Widget({
      style_class: 'transcriber-pill-leading-slot',
      layout_manager: new Clutter.BinLayout(),
      clip_to_allocation: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this.icon = new St.Icon({
      icon_name: 'audio-input-microphone-symbolic',
      icon_size: 16,
      style_class: 'transcriber-pill-icon',
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this.leadingSlot.add_child(this.icon);

    this.spinner = new Animation.Spinner(16, {
      animate: false,
      hideOnStop: true,
    });
    this.spinner.x_align = Clutter.ActorAlign.CENTER;
    this.spinner.y_align = Clutter.ActorAlign.CENTER;
    this.leadingSlot.add_child(this.spinner);
    this.pillBox.add_child(this.leadingSlot);

    this.contentSlot = new St.Widget({
      style_class: 'transcriber-pill-content-slot',
      layout_manager: new Clutter.BinLayout(),
      clip_to_allocation: true,
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this.visualizerArea = new St.DrawingArea({
      style_class: 'transcriber-pill-visualizer',
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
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
    this.contentSlot.add_child(this.visualizerArea);

    const createStatusLabel = (): St.Label => {
      const label = new St.Label({
        text: '',
        style_class: 'transcriber-pill-status',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        visible: false,
      });
      label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
      label.clutter_text.single_line_mode = true;
      return label;
    };
    this.statusLabels = [createStatusLabel(), createStatusLabel()];
    this.contentSlot.add_child(this.statusLabels[0]);
    this.contentSlot.add_child(this.statusLabels[1]);
    this.pillBox.add_child(this.contentSlot);

    this.closeButton = new St.Button({
      style_class: 'icon-button transcriber-pill-close',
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
      if (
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
      style_class: 'popup-menu-content transcriber-preview-card',
      vertical: false,
      x_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });

    this.previewLabel = new St.Label({
      text: '',
      style_class: 'transcriber-pill-preview',
    });
    this.previewLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    this.previewLabel.clutter_text.line_wrap = true;
    this.previewLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    this.previewLabel.clutter_text.single_line_mode = false;
    this.previewLabel.clutter_text.use_markup = true;
    this.previewViewport = new PreviewViewport();
    this.previewViewport.setLabel(this.previewLabel);
    this.previewViewport.setMaxLines(this.livePreviewMaxLines);
    this.previewViewport.onFrame = () => {
      if (this.container.visible) {
        this.reposition();
      }
    };
    this.previewBox.add_child(this.previewViewport);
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

    if (state === 'IDLE' || state === 'OUTPUTTING' || state === 'ERROR') {
      this.hideOverlay();
      return;
    }

    const shouldAnimateStage = this.isShowing && this.container.visible;
    this.clearStateClasses();

    switch (state) {
      case 'RECORDING': {
        this.pillBox.add_style_class_name('transcriber-pill-recording');
        this.icon.icon_name = 'audio-input-microphone-symbolic';
        this.transitionSlotActor('leading', this.icon, shouldAnimateStage);
        this.transitionSlotActor('content', this.visualizerArea, shouldAnimateStage);
        this.closeButton.show();
        this.resetVisualizer();
        this.clearLivePreview();
        break;
      }
      case 'TRANSCRIBING': {
        this.pillBox.add_style_class_name('transcriber-pill-transcribing');
        this.spinner.play();
        this.transitionSlotActor('leading', this.spinner, shouldAnimateStage);
        this.stopAnimationLoop();
        this.hidePreviewCard(shouldAnimateStage);
        this.showStatusText(message?.trim() || 'Transcribing', shouldAnimateStage);
        this.closeButton.show();
        break;
      }
      case 'POST_PROCESSING': {
        this.pillBox.add_style_class_name('transcriber-pill-postprocessing');
        this.spinner.play();
        this.transitionSlotActor('leading', this.spinner, shouldAnimateStage);
        this.stopAnimationLoop();
        this.hidePreviewCard(shouldAnimateStage);
        this.showStatusText(message?.trim() || 'Refining', shouldAnimateStage);
        this.closeButton.show();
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
    this.previewViewport.setMaxLines(this.livePreviewMaxLines);
    if (this.container.visible && this.previewBox.visible) {
      this.reposition();
    }
  }

  setLivePreviewFont(font: string): void {
    if (this.destroyed) {
      return;
    }

    this.livePreviewFont = font;
    this.previewViewport.releaseHeight();
    this.renderLivePreview();
  }

  setLivePreviewLineHeight(lineHeight: number): void {
    if (this.destroyed) {
      return;
    }

    this.livePreviewLineHeight = lineHeight;
    this.previewViewport.releaseHeight();
    this.renderLivePreview();
  }

  setLivePreviewTypewriter(enabled: boolean): void {
    if (this.destroyed) {
      return;
    }

    this.livePreviewTypewriter = enabled;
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

    this.stopAnimationLoop();
    this.spinner.stop();
    this.previewViewport.stopAnimation();
    this.container.remove_all_transitions();
    this.pillBox.remove_all_transitions();
    this.previewBox.remove_all_transitions();
    this.resetSlotTransitions();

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

    const now = GLib.get_monotonic_time() / 1000;
    const animate = St.Settings.get().enable_animations;
    const revealStyle = this.livePreviewTypewriter ? 'typewriter' : 'words';
    this.textReveal.update(this.lastCommitted, this.lastDraft, now, animate ? revealStyle : 'none');
    this.previewLineHeight = this.measurePreviewLineHeight();
    const markup = formatPreviewMarkup(
      this.textReveal.segments(now),
      this.livePreviewFont,
      this.previewLineHeight,
    );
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
      this.previewLabel.remove_style_class_name('transcriber-pill-preview-ltr');
      this.previewLabel.add_style_class_name('transcriber-pill-preview-rtl');
    } else {
      this.previewLabel.set_text_direction(Clutter.TextDirection.LTR);
      this.previewLabel.clutter_text.set_text_direction(Clutter.TextDirection.LTR);
      this.previewLabel.remove_style_class_name('transcriber-pill-preview-rtl');
      this.previewLabel.add_style_class_name('transcriber-pill-preview-ltr');
    }

    const wasHiding = this.isPreviewHiding;
    const wasVisible = this.previewBox.visible;
    const prevY = this.container.y;

    if (wasHiding) {
      this.isPreviewHiding = false;
      this.previewBox.remove_all_transitions();
      this.pillBox.remove_all_transitions();
    }

    // Shown first: a hidden card has no style yet, so its text would be measured wrong.
    this.previewBox.show();
    this.previewViewport.setMarkup(markup, wasVisible && !wasHiding && animate);
    this.previewMarkup = markup;
    this.isRevealPending = this.textReveal.isAnimating(now);

    if (this.container.visible) {
      this.reposition();
      const deltaY = prevY - this.container.y;

      if (wasHiding) {
        if (deltaY !== 0) {
          this.pillBox.translation_y += deltaY;
          this.previewBox.translation_y += deltaY;
        }
        this.pillBox.ease({
          translationY: 0,
          duration: OVERLAY_SHOW_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this.previewBox.ease({
          opacity: 255,
          translationY: 0,
          duration: OVERLAY_SHOW_DURATION_MS,
          mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
      } else if (!wasVisible) {
        // Later height changes are animated frame by frame by the viewport.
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
      }
    }
  }

  /** Advances the word animation; only opacity changes, so the layout stays put. */
  private stepTextReveal(now: number): void {
    const markup = formatPreviewMarkup(
      this.textReveal.segments(now),
      this.livePreviewFont,
      this.previewLineHeight,
    );
    if (markup !== this.previewMarkup) {
      this.previewMarkup = markup;
      this.previewLabel.clutter_text.set_markup(markup);
    }
    this.isRevealPending = this.textReveal.isAnimating(now);
  }

  /**
   * Line height in device Pango units, taken from the preview font alone so every script gets
   * the same spacing.
   */
  private measurePreviewLineHeight(): number {
    const font = this.previewLabel.get_theme_node().get_font();
    if (this.livePreviewFont.length > 0) {
      font.merge(Pango.FontDescription.from_string(this.livePreviewFont), true);
    }
    const metrics = this.previewLabel.clutter_text.get_pango_context().get_metrics(font, null);
    return Math.round(
      metrics.get_height() * this.livePreviewLineHeight * this.previewLabel.get_resource_scale(),
    );
  }

  private hidePreviewCard(animate = true): void {
    if (!this.previewBox.visible) {
      this.isPreviewHiding = false;
      return;
    }

    if (!animate || !this.container.visible || !this.isShowing) {
      this.isPreviewHiding = false;
      this.previewBox.remove_all_transitions();
      this.previewBox.opacity = 255;
      this.previewBox.translation_y = 0;
      this.previewBox.hide();
      this.pillBox.remove_all_transitions();
      this.pillBox.translation_y = 0;
      if (this.container.visible) {
        this.reposition();
      }
      return;
    }

    if (this.isPreviewHiding) {
      return;
    }

    this.isPreviewHiding = true;
    const slideOutY = this.position === 'top' ? -OVERLAY_SLIDE_OFFSET_PX : OVERLAY_SLIDE_OFFSET_PX;

    let settleDeltaY = 0;
    if (this.position === 'bottom') {
      const monitor = Main.layoutManager.primaryMonitor;
      const forWidth = monitor ? monitor.width : -1;
      const [, totalNatH] = this.container.get_preferred_height(forWidth);
      const [, pillNatH] = this.pillBox.get_preferred_height(forWidth);
      settleDeltaY = Math.round(Math.max(0, totalNatH - pillNatH));
    }

    this.previewBox.remove_all_transitions();
    this.previewBox.ease({
      opacity: 0,
      translationY: slideOutY,
      duration: OVERLAY_HIDE_DURATION_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onComplete: () => {
        if (this.destroyed || !this.isPreviewHiding) {
          return;
        }
        this.isPreviewHiding = false;
        this.previewBox.hide();
        this.previewBox.opacity = 255;
        this.previewBox.translation_y = 0;
        this.pillBox.remove_all_transitions();
        this.pillBox.translation_y = 0;
        if (this.container.visible) {
          this.reposition();
        }
      },
    });

    if (settleDeltaY > 0) {
      this.pillBox.remove_all_transitions();
      this.pillBox.ease({
        translationY: settleDeltaY,
        duration: OVERLAY_HIDE_DURATION_MS,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      });
    }
  }

  private clearLivePreview(): void {
    this.isPreviewHiding = false;
    this.lastCommitted = '';
    this.lastDraft = '';
    this.textReveal.reset();
    this.isRevealPending = false;
    this.previewMarkup = '';
    this.previewViewport.setMarkup('', false);
    this.previewViewport.releaseHeight();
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
        if (this.isRevealPending) {
          this.stepTextReveal(nowUs / 1000);
        }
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

  private getSlotActors(slot: 'leading' | 'content'): Clutter.Actor[] {
    return slot === 'leading'
      ? [this.icon, this.spinner]
      : [this.visualizerArea, this.statusLabels[0], this.statusLabels[1]];
  }

  private getActiveSlotActor(slot: 'leading' | 'content'): Clutter.Actor | null {
    return slot === 'leading' ? this.activeLeadingActor : this.activeContentActor;
  }

  private setActiveSlotActor(slot: 'leading' | 'content', actor: Clutter.Actor | null): void {
    if (slot === 'leading') {
      this.activeLeadingActor = actor;
    } else {
      this.activeContentActor = actor;
    }
  }

  private hideSlotActor(actor: Clutter.Actor): void {
    actor.remove_all_transitions();
    actor.opacity = 255;
    actor.translation_y = 0;
    if (actor === this.spinner) {
      this.spinner.stop();
    } else {
      actor.hide();
    }
  }

  private resetSlotTransitions(): void {
    for (const actor of [...this.getSlotActors('leading'), ...this.getSlotActors('content')]) {
      actor.remove_all_transitions();
      actor.opacity = 255;
      actor.translation_y = 0;
    }
  }

  private transitionSlotActor(
    slot: 'leading' | 'content',
    next: Clutter.Actor,
    animate: boolean,
  ): void {
    const current = this.getActiveSlotActor(slot);
    if (current === next) {
      next.remove_all_transitions();
      next.opacity = 255;
      next.translation_y = 0;
      next.show();
      return;
    }

    this.setActiveSlotActor(slot, next);

    if (!animate || !current) {
      for (const actor of this.getSlotActors(slot)) {
        if (actor !== next) {
          this.hideSlotActor(actor);
        }
      }
      next.remove_all_transitions();
      next.opacity = 255;
      next.translation_y = 0;
      next.show();
      return;
    }

    for (const actor of this.getSlotActors(slot)) {
      if (actor !== current && actor !== next) {
        this.hideSlotActor(actor);
      }
    }

    current.remove_all_transitions();
    current.ease({
      opacity: 0,
      translationY: -STAGE_SLIDE_OFFSET_PX,
      duration: STAGE_SWITCH_DURATION_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onComplete: () => {
        if (this.destroyed || this.getActiveSlotActor(slot) === current) {
          return;
        }
        this.hideSlotActor(current);
      },
    });

    next.remove_all_transitions();
    next.opacity = 0;
    next.translation_y = STAGE_SLIDE_OFFSET_PX;
    next.show();
    next.ease({
      opacity: 255,
      translationY: 0,
      duration: STAGE_SWITCH_DURATION_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
  }

  private showStatusText(text: string, animate: boolean): void {
    const currentLabel = this.statusLabels[this.activeStatusIndex];
    if (this.activeContentActor === currentLabel) {
      if (currentLabel.text === text) {
        this.transitionSlotActor('content', currentLabel, animate);
        return;
      }
      this.activeStatusIndex = this.activeStatusIndex === 0 ? 1 : 0;
    }

    const nextLabel = this.statusLabels[this.activeStatusIndex];
    nextLabel.text = text;
    this.transitionSlotActor('content', nextLabel, animate);
  }

  private clearStateClasses(): void {
    for (const cls of STATE_STYLE_CLASSES) {
      this.pillBox.remove_style_class_name(cls);
    }
  }

  private clampPreviewLines(lines: number): number {
    if (!Number.isFinite(lines)) {
      return DEFAULT_LIVE_PREVIEW_MAX_LINES;
    }
    return Math.max(MIN_LIVE_PREVIEW_LINES, Math.min(MAX_LIVE_PREVIEW_LINES, Math.round(lines)));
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
      this.activeLeadingActor = null;
      this.activeContentActor = null;
      this.resetSlotTransitions();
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
          this.activeLeadingActor = null;
          this.activeContentActor = null;
          this.resetSlotTransitions();
          this.spinner.stop();
          this.resetVisualizer();
          this.clearLivePreview();
        }
      },
    });
  }

  private syncVisibilityAndPosition(): void {
    if (
      this.position === 'hidden' ||
      this.state === 'IDLE' ||
      this.state === 'OUTPUTTING' ||
      this.state === 'ERROR'
    ) {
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
