import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';
import type Cairo from 'cairo';
import type { RevealSegment, RevealStyle } from '../core/textReveal.js';

const ANIMATION_DURATION_MS = 160;
const DRAFT_ALPHA = 0.55;
/** How far below its line a word starts in the rise style. */
const RISE_PX = 5;
/** Share of the accent color in a new word in the highlight style; the rest is the text color. */
const HIGHLIGHT_ACCENT_SHARE = 0.75;

const utf8 = new TextEncoder();

/** A word the wipe style has not fully uncovered, as UTF-8 byte indexes into the text. */
interface Covered {
  start: number;
  end: number;
  /** Where its last character starts. */
  last: number;
  progress: number;
  rtl: boolean;
}

interface Placement {
  height: number;
  /** Vertical position of the first line; negative once older lines have scrolled off. */
  offset: number;
  /** Where the first line starts in reading order: its left edge, or its right edge if RTL. */
  edge: number;
}

const EMPTY_PLACEMENT: Placement = { height: 0, offset: 0, edge: 0 };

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
    private covered: Covered[] = [];
    private animation: RevealStyle = 'rise';
    private font = '';
    private lineHeight = 1.5;
    private maxLines = 1;
    private centered = false;
    /** Built from the current style on first use, dropped when the style changes. */
    private grid: { layout: Pango.Layout; pitch: number; baseline: number } | null = null;
    private heldLines = 0;
    private timeline: Clutter.Timeline | null = null;
    /** Where the running animation started from. */
    private start: Placement = EMPTY_PLACEMENT;
    /** Called on each animation frame, so the owner can re-anchor the resizing card. */
    onFrame: (() => void) | null = null;

    /** Width of the text in logical pixels; the card adds its padding around it. */
    setWidth(width: number): void {
      this.set_style(`width: ${width}px;`);
      this.releaseHeight();
    }

    setAnimation(animation: RevealStyle): void {
      this.animation = animation;
      if (this.segments.length > 0 && this.applyMarkup()) {
        this.queue_repaint();
      }
    }

    /** Centers the text while it fits on one line; longer text follows its direction. */
    setCentered(centered: boolean): void {
      this.centered = centered;
      this.stopAnimation();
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
      this.covered = [];
      this.grid?.layout.set_text('', -1);
      this.heldLines = 0;
      this.stopAnimation();
    }

    /** Replaces the text; with `animate`, the card grows and older lines glide into place. */
    setSegments(segments: RevealSegment[], animate: boolean): void {
      const shouldAnimate = animate && this.heldLines > 0;
      const width = this.get_preferred_width(-1)[1];
      const oldTarget = shouldAnimate ? this.target(width) : EMPTY_PLACEMENT;
      const shown = this.animated(oldTarget);

      this.segments = segments;
      this.applyMarkup();
      this.holdLines();

      if (!shouldAnimate) {
        this.stopAnimation();
        return;
      }
      const target = this.target(width);
      if (
        target.height !== oldTarget.height ||
        target.offset !== oldTarget.offset ||
        target.edge !== oldTarget.edge
      ) {
        this.startAnimation(shown);
      }
      this.queue_repaint();
    }

    /** Changes only how far each part has animated, leaving a running glide untouched. */
    setProgress(segments: RevealSegment[]): void {
      this.segments = segments;
      // A wipe moves its clip without changing the markup.
      if (this.applyMarkup() || this.animation === 'wipe') {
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
      const theme = this.get_theme_node();
      const color = theme.get_foreground_color();
      const [hasAccent, accent] = theme.lookup_color('-preview-highlight', false);
      const themeAlpha = color.alpha / 255;
      let bytes = 0;
      this.covered = [];
      const markup = this.segments
        .map(({ text, progress, draft }) => {
          const attributes: string[] = [];
          let visibility = 1;
          if (this.animation === 'fade' || this.animation === 'rise') {
            visibility = progress;
          } else if (this.animation === 'typewriter') {
            visibility = progress > 0 ? 1 : 0;
          }
          if (this.animation === 'rise' && progress < 1) {
            // Whole pixels, or the glyphs shimmer on the way up.
            attributes.push(`rise="${-Math.round((1 - progress) * RISE_PX) * Pango.SCALE}"`);
          }
          if (this.animation === 'highlight' && progress < 1 && hasAccent) {
            const share = (1 - progress) * HIGHLIGHT_ACCENT_SHARE;
            const mixed = (['red', 'green', 'blue'] as const)
              .map((channel) =>
                Math.round(color[channel] + (accent[channel] - color[channel]) * share)
                  .toString(16)
                  .padStart(2, '0'),
              )
              .join('');
            attributes.push(`foreground="#${mixed}"`);
          }
          if (this.animation === 'wipe') {
            const length = utf8.encode(text).length;
            if (progress < 1) {
              const rtl = Pango.find_base_dir(text, -1) === Pango.Direction.RTL;
              const end = bytes + length;
              const last = end - utf8.encode(Array.from(text).at(-1)).length;
              this.covered.push({ start: bytes, end, last, progress, rtl });
            }
            bytes += length;
          }
          const percent = Math.round(visibility * (draft ? DRAFT_ALPHA : 1) * themeAlpha * 100);
          if (percent !== 100) {
            // Pango rejects an alpha of zero, so hidden text gets the smallest value instead.
            attributes.push(`alpha="${percent === 0 ? '1' : `${percent}%`}"`);
          }
          const escaped = GLib.markup_escape_text(text, -1);
          return attributes.length > 0
            ? `<span ${attributes.join(' ')}>${escaped}</span>`
            : escaped;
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

    private isRightToLeft(): boolean {
      const text = this.ensureGrid().layout.get_text();
      return Pango.find_base_dir(text, -1) === Pango.Direction.RTL;
    }

    /**
     * The resting placement at this width. Text shorter than the card sits at the top; longer
     * text is anchored to the bottom.
     */
    private target(width: number): Placement {
      if (this.segments.length === 0) {
        return EMPTY_PLACEMENT;
      }
      const lines = this.lineCount(width);
      const shownLines = Math.max(this.heldLines, Math.min(lines, this.maxLines));
      const { layout, pitch } = this.ensureGrid();
      const rtl = this.isRightToLeft();
      let edge = rtl ? width : 0;
      // A card that has already held several lines does not go back to centering.
      if (this.centered && lines === 1 && this.heldLines <= 1) {
        const lineWidth = layout.get_line_readonly(0)!.get_extents()[1]!.width / Pango.SCALE;
        edge = Math.round((width + (rtl ? lineWidth : -lineWidth)) / 2);
      }
      return { height: shownLines * pitch, offset: Math.min(0, shownLines - lines) * pitch, edge };
    }

    private animated(target: Placement): Placement {
      if (!this.timeline) {
        return target;
      }
      const progress = this.timeline.get_progress();
      // Whole pixels only, or the glyphs shimmer while gliding.
      const between = (from: number, to: number): number =>
        Math.round(from + (to - from) * progress);
      return {
        height: between(this.start.height, target.height),
        offset: between(this.start.offset, target.offset),
        edge: between(this.start.edge, target.edge),
      };
    }

    private startAnimation(from: Placement): void {
      this.timeline?.stop();
      this.start = from;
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

    /**
     * Clips out what the wipe has not reached on this line: the end of each word in its own
     * reading direction. `lineX` is where the line is drawn.
     */
    private clipCovered(
      cr: Cairo.Context,
      line: Pango.LayoutLine,
      lineX: number,
      band: { top: number; height: number; width: number; surfaceHeight: number },
    ): void {
      const lineEnd = line.start_index + line.length;
      let clipped = false;
      for (const { start, end, last, progress, rtl } of this.covered) {
        if (start >= lineEnd || end <= line.start_index) {
          continue;
        }
        // Not get_x_ranges(): its binding drops the end of every range.
        const first = line.index_to_x(Math.max(start, line.start_index), false);
        const final =
          end <= lineEnd ? line.index_to_x(last, true) : line.index_to_x(lineEnd, false);
        const width = Math.abs(final - first) / Pango.SCALE;
        const hidden = width * (1 - progress);
        const left = lineX + Math.min(first, final) / Pango.SCALE;
        cr.rectangle(rtl ? left : left + width - hidden, band.top, hidden, band.height);
        clipped = true;
      }
      if (clipped) {
        cr.rectangle(0, 0, band.width, band.surfaceHeight);
        // Even-odd turns the word rectangles into holes in the surface-sized one.
        cr.setFillRule(1);
        cr.clip();
      }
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
        const [width, surfaceHeight] = this.get_surface_size();
        const { offset, edge } = this.animated(this.target(width));
        const { layout, pitch, baseline } = this.ensureGrid();
        const rtl = this.isRightToLeft();
        const color = this.get_theme_node().get_foreground_color();
        cr.setSourceRGBA(color.red / 255, color.green / 255, color.blue / 255, color.alpha / 255);

        const lines = layout.get_iter();
        let index = 0;
        do {
          // Line extents carry the horizontal alignment, including right-to-left text.
          const extents = lines.get_line_extents()[1]!;
          let x = extents.x / Pango.SCALE;
          if (index === 0) {
            x = rtl ? edge - extents.width / Pango.SCALE : edge;
          }
          const line = lines.get_line_readonly()!;
          const top = offset + index * pitch;
          cr.save();
          if (this.covered.length > 0) {
            const band = { top, height: pitch, width, surfaceHeight };
            this.clipCovered(cr, line, x, band);
          }
          cr.moveTo(x, top + baseline);
          PangoCairo.show_layout_line(cr, line);
          cr.restore();
          index++;
        } while (lines.next_line());
      } finally {
        cr.$dispose();
      }
    }
  },
);
