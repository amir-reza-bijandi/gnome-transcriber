import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

const ANIMATION_DURATION_MS = 160;

/**
 * Clips a wrapping label to its last `maxLines` lines, so older lines scroll off the top
 * as text is appended. The height only grows until released, because revised transcripts
 * re-wrap and mixed scripts have uneven line boxes.
 */
export const PreviewViewport = GObject.registerClass(
  class TranscriberPreviewViewport extends St.Widget {
    private label: St.Label | null = null;
    private maxLines = 1;
    private timeline: Clutter.Timeline | null = null;
    private heldHeight = 0;
    /** Label offset and viewport height when the running animation started. */
    private startY = 0;
    private startHeight = 0;
    /** Called on each animation frame, so the owner can re-anchor the resizing card. */
    onFrame: (() => void) | null = null;

    setLabel(label: St.Label): void {
      this.label = label;
      this.clip_to_allocation = true;
      this.add_child(label);
    }

    setMaxLines(maxLines: number): void {
      this.maxLines = maxLines;
      this.releaseHeight();
      this.holdHeight();
    }

    /** Lets the next text set the height afresh, even if that shrinks the card. */
    releaseHeight(): void {
      this.heldHeight = 0;
      this.stopAnimation();
    }

    /** Replaces the text; with `animate`, the card grows and older lines glide into place. */
    setMarkup(markup: string, animate: boolean): void {
      if (!this.label) {
        return;
      }
      const shouldAnimate = animate && this.heldHeight > 0;
      const [, width] = this.get_preferred_width(-1);
      const oldHeight = shouldAnimate ? this.targetHeight(width) : 0;
      const oldY = shouldAnimate ? this.targetY(width, oldHeight) : 0;
      const shownHeight = this.animatedHeight(oldHeight);
      const shownY = this.animatedY(oldY);
      this.label.clutter_text.set_markup(markup);
      this.holdHeight();
      if (!shouldAnimate) {
        this.stopAnimation();
        return;
      }
      if (this.heldHeight !== oldHeight || this.targetY(width, this.heldHeight) !== oldY) {
        this.startAnimation(shownY, shownHeight);
      }
    }

    stopAnimation(): void {
      this.timeline?.stop();
      this.timeline = null;
      this.queue_relayout();
    }

    /** Height at this width, never below the held one. */
    private targetHeight(forWidth: number): number {
      return Math.max(this.heldHeight, this.measureClippedHeight(forWidth));
    }

    private holdHeight(): void {
      const [, width] = this.get_preferred_width(-1);
      this.heldHeight = this.targetHeight(width);
      this.queue_relayout();
    }

    /** Text shorter than the viewport sits at the top; longer text is anchored to the bottom. */
    private targetY(width: number, height: number): number {
      const fullHeight = this.label?.get_preferred_height(width)[1] ?? 0;
      return Math.min(0, height - fullHeight);
    }

    private animatedY(targetY: number): number {
      return this.timeline
        ? this.startY + (targetY - this.startY) * this.timeline.get_progress()
        : targetY;
    }

    private animatedHeight(targetHeight: number): number {
      return this.timeline
        ? Math.round(
            this.startHeight + (targetHeight - this.startHeight) * this.timeline.get_progress(),
          )
        : targetHeight;
    }

    private startAnimation(startY: number, startHeight: number): void {
      this.timeline?.stop();
      this.startY = startY;
      this.startHeight = startHeight;
      const timeline = Clutter.Timeline.new_for_actor(this, ANIMATION_DURATION_MS);
      timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
      timeline.connect('new-frame', () => {
        this.queue_relayout();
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

    override vfunc_get_preferred_width(forHeight: number): [number, number] {
      return this.label?.get_preferred_width(forHeight) ?? [0, 0];
    }

    override vfunc_get_preferred_height(forWidth: number): [number, number] {
      const height = this.animatedHeight(this.targetHeight(forWidth));
      return [height, height];
    }

    /** Height of the last `maxLines` lines of the text. */
    private measureClippedHeight(forWidth: number): number {
      if (!this.label) {
        return 0;
      }
      const [, fullHeight] = this.label.get_preferred_height(forWidth);
      // ClutterText lays out in device pixels, so the wrap width has to be scaled to match.
      const layout = this.label.clutter_text.get_layout().copy();
      if (forWidth >= 0) {
        layout.set_width(Math.round(forWidth * this.get_resource_scale() * Pango.SCALE));
      }
      const hiddenLines = layout.get_line_count() - this.maxLines;
      if (hiddenLines <= 0) {
        return fullHeight;
      }

      const iter = layout.get_iter();
      for (let line = 0; line < hiddenLines; line++) {
        iter.next_line();
      }
      const [firstVisibleY] = iter.get_line_yrange();
      const [, layoutHeight] = layout.get_size();
      return Math.round(fullHeight * (1 - firstVisibleY / layoutHeight));
    }

    override vfunc_allocate(box: Clutter.ActorBox): void {
      this.set_allocation(box);
      if (!this.label) {
        return;
      }
      const width = box.get_width();
      const [, fullHeight] = this.label.get_preferred_height(width);
      // Whole pixels only, or the glyphs shimmer while gliding.
      const y1 = Math.round(this.animatedY(this.targetY(width, this.targetHeight(width))));
      this.label.allocate(new Clutter.ActorBox({ x1: 0, y1, x2: width, y2: y1 + fullHeight }));
    }
  },
);
