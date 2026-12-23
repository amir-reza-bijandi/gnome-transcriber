import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import type Cairo from 'cairo';
import type { RevealSegment } from '../core/textReveal.js';

const ANIMATION_DURATION_MS = 160;
const DRAFT_ALPHA = 0.55;

/**
 * Draws the last `maxLines` lines of the wrapped live transcript on a fixed line grid: every
 * line has the same height and baseline, whichever fonts Pango falls back to for its script.
 * Older lines scroll off the top. The height only grows until released, because revised
 * transcripts re-wrap.
 */
export const PreviewText = GObject.registerClass(
  class TranscriberPreviewText extends St.DrawingArea {
    private segments: RevealSegment[] = [];
    private markup = '';
    private font = '';
    private lineHeight = 1.5;
    private maxLines = 1;
    /** Built from the current style on first use, dropped when the style changes. */
    private grid: { layout: Pango.Layout; pitch: number; baseline: number } | null = null;
    private heldLines = 0;
    private timeline: Clutter.Timeline | null = null;
    /** Text offset and height when the running animation started. */
    private startOffset = 0;
    private startHeight = 0;
    /** Called on each animation frame, so the owner can re-anchor the resizing card. */
    onFrame: (() => void) | null = null;

    /** Width of the text in logical pixels; the card adds its padding around it. */
    setWidth(width: number): void {
      this.set_style(`width: ${width}px;`);
      this.releaseHeight();
    }

    setTextStyle(font: string, lineHeight: number): void {
      this.font = font;
      this.lineHeight = lineHeight;
      this.grid = null;
      this.releaseHeight();
    }

    setMaxLines(maxLines: number): void {
      this.maxLines = maxLines;
      this.releaseHeight();
    }

    /** Lets the text set the height afresh, even if that shrinks the card. */
    releaseHeight(): void {
      this.heldLines = 0;
      this.holdLines();
      this.stopAnimation();
    }

    clear(): void {
      this.segments = [];
      this.markup = '';
      this.grid?.layout.set_text('', -1);
      this.heldLines = 0;
      this.stopAnimation();
    }

    /** Replaces the text; with `animate`, the card grows and older lines glide into place. */
    setSegments(segments: RevealSegment[], animate: boolean): void {
      const shouldAnimate = animate && this.heldLines > 0;
      const width = this.get_preferred_width(-1)[1];
      const oldTarget = shouldAnimate ? this.target(width) : { height: 0, offset: 0 };
      const shown = this.animated(oldTarget);

      this.segments = segments;
      this.applyMarkup();
      this.holdLines();

      if (!shouldAnimate) {
        this.stopAnimation();
        return;
      }
      const target = this.target(width);
      if (target.height !== oldTarget.height || target.offset !== oldTarget.offset) {
        this.startAnimation(shown);
      }
      this.queue_repaint();
    }

    /** Changes only how visible each part is, leaving a running glide untouched. */
    setOpacities(segments: RevealSegment[]): void {
      this.segments = segments;
      if (this.applyMarkup()) {
        this.queue_repaint();
      }
    }

    stopAnimation(): void {
      this.timeline?.stop();
      this.timeline = null;
      this.queue_relayout();
      this.queue_repaint();
    }

    private ensureGrid(): { layout: Pango.Layout; pitch: number; baseline: number } {
      if (this.grid) {
        return this.grid;
      }
      const font = this.get_theme_node().get_font();
      if (this.font.length > 0) {
        font.merge(Pango.FontDescription.from_string(this.font), true);
      }
      const context = this.create_pango_context();
      const layout = Pango.Layout.new(context);
      layout.set_font_description(font);
      layout.set_wrap(Pango.WrapMode.WORD_CHAR);

      // The grid comes from the preview font alone, so fallback fonts cannot move a line.
      const metrics = context.get_metrics(font, null);
      const ascent = metrics.get_ascent() / Pango.SCALE;
      const descent = metrics.get_descent() / Pango.SCALE;
      const pitch = Math.round((metrics.get_height() / Pango.SCALE) * this.lineHeight);
      const baseline = Math.round((pitch - ascent - descent) / 2 + ascent);

      this.grid = { layout, pitch, baseline };
      this.markup = '';
      this.applyMarkup();
      return this.grid;
    }

    /** Returns whether the layout changed. */
    private applyMarkup(): boolean {
      const { layout } = this.ensureGrid();
      const themeAlpha = this.get_theme_node().get_foreground_color().alpha / 255;
      const markup = this.segments
        .map(({ text, opacity, draft }) => {
          const escaped = GLib.markup_escape_text(text, -1);
          const percent = Math.round(opacity * (draft ? DRAFT_ALPHA : 1) * themeAlpha * 100);
          if (percent === 100) {
            return escaped;
          }
          // Pango rejects an alpha of zero, so hidden text gets the smallest value instead.
          return `<span alpha="${percent === 0 ? '1' : `${percent}%`}">${escaped}</span>`;
        })
        .join('');
      if (markup === this.markup) {
        return false;
      }
      this.markup = markup;
      layout.set_markup(markup, -1);
      return true;
    }

    private lineCount(width: number): number {
      const { layout } = this.ensureGrid();
      layout.set_width(width * Pango.SCALE);
      return layout.get_line_count();
    }

    private holdLines(): void {
      if (this.segments.length === 0) {
        return;
      }
      const lines = this.lineCount(this.get_preferred_width(-1)[1]);
      this.heldLines = Math.max(this.heldLines, Math.min(lines, this.maxLines));
      this.queue_relayout();
    }

    /**
     * The resting height and text offset at this width. Text shorter than the card sits at the
     * top; longer text is anchored to the bottom.
     */
    private target(width: number): { height: number; offset: number } {
      if (this.segments.length === 0) {
        return { height: 0, offset: 0 };
      }
      const lines = this.lineCount(width);
      const shownLines = Math.max(this.heldLines, Math.min(lines, this.maxLines));
      const { pitch } = this.ensureGrid();
      return { height: shownLines * pitch, offset: Math.min(0, shownLines - lines) * pitch };
    }

    private animated(target: { height: number; offset: number }): {
      height: number;
      offset: number;
    } {
      if (!this.timeline) {
        return target;
      }
      const progress = this.timeline.get_progress();
      // Whole pixels only, or the glyphs shimmer while gliding.
      return {
        height: Math.round(this.startHeight + (target.height - this.startHeight) * progress),
        offset: Math.round(this.startOffset + (target.offset - this.startOffset) * progress),
      };
    }

    private startAnimation(from: { height: number; offset: number }): void {
      this.timeline?.stop();
      this.startHeight = from.height;
      this.startOffset = from.offset;
      const timeline = Clutter.Timeline.new_for_actor(this, ANIMATION_DURATION_MS);
      timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
      timeline.connect('new-frame', () => {
        this.queue_relayout();
        this.queue_repaint();
        this.onFrame?.();
      });
      timeline.connect('completed', () => {
        this.stopAnimation();
        this.onFrame?.();
      });
      this.timeline = timeline;
      timeline.start();
      this.queue_relayout();
    }

    override vfunc_get_preferred_height(forWidth: number): [number, number] {
      const width = forWidth >= 0 ? forWidth : this.get_preferred_width(-1)[1];
      const { height } = this.animated(this.target(width));
      return [height, height];
    }

    override vfunc_style_changed(): void {
      this.grid = null;
      // The parent repaints.
      super.vfunc_style_changed();
      this.queue_relayout();
    }

    override vfunc_repaint(): void {
      const cr = this.get_context() as unknown as Cairo.Context & { $dispose: () => void };
      try {
        if (this.segments.length === 0) {
          return;
        }
        // Never ask for the allocation here: a pending relayout would run on the spot and
        // repaint again, freeing the buffer being drawn into and crashing the Shell.
        const [width] = this.get_surface_size();
        const { offset } = this.animated(this.target(width));
        const { layout, pitch, baseline } = this.ensureGrid();
        const color = this.get_theme_node().get_foreground_color();
        cr.setSourceRGBA(color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255);

        const lines = layout.get_iter();
        let top = offset;
        do {
          // Line extents carry the horizontal alignment, including right-to-left text.
          const extents = lines.get_line_extents()[1]!;
          cr.moveTo(extents.x / Pango.SCALE, top + baseline);
          PangoCairo.show_layout_line(cr, lines.get_line_readonly()!);
          top += pitch;
        } while (lines.next_line());
      } finally {
        cr.$dispose();
      }
    }
  },
);
