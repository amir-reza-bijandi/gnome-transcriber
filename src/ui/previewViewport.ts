import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

const ANIMATION_DURATION_MS = 160;

/**
 * Clips a wrapping label to its last `maxLines` lines, so older lines scroll off the top
 * as text is appended.
 */
export const PreviewViewport = GObject.registerClass(
  class TranscriberPreviewViewport extends St.Widget {
    private label: St.Label | null = null;
    private maxLines = 1;
    private timeline: Clutter.Timeline | null = null;
    /** Distance the text still has to glide when the running animation started. */
    private scrollDistance = 0;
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
      this.queue_relayout();
    }

    /** Replaces the text; with `animate`, the card grows and older lines glide into place. */
    setMarkup(markup: string, animate: boolean): void {
      if (!this.label) {
        return;
      }
      const before = animate ? this.measureFullHeight() : 0;
      const shownHeight = animate
        ? this.get_preferred_height(this.get_preferred_width(-1)[1])[1]
        : 0;
      this.label.clutter_text.set_markup(markup);
      if (!animate) {
        this.stopAnimation();
        return;
      }
      const delta = this.measureFullHeight() - before;
      if (delta !== 0) {
        this.startAnimation(delta + this.remainingScroll(), shownHeight);
      }
    }

    stopAnimation(): void {
      this.timeline?.stop();
      this.timeline = null;
      this.queue_relayout();
    }

    private measureFullHeight(): number {
      const [, width] = this.get_preferred_width(-1);
      return this.label?.get_preferred_height(width)[1] ?? 0;
    }

    private remainingScroll(): number {
      return this.timeline ? this.scrollDistance * (1 - this.timeline.get_progress()) : 0;
    }

    private startAnimation(scrollDistance: number, startHeight: number): void {
      this.timeline?.stop();
      this.scrollDistance = scrollDistance;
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
      let height = this.measureClippedHeight(forWidth);
      if (this.timeline) {
        const progress = this.timeline.get_progress();
        height = Math.round(this.startHeight + (height - this.startHeight) * progress);
      }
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
      const height = box.get_height();
      const [, fullHeight] = this.label.get_preferred_height(width);
      // Bottom-anchor the full text: the overflow sits above the clip.
      const y1 = height - fullHeight + this.remainingScroll();
      this.label.allocate(new Clutter.ActorBox({ x1: 0, y1, x2: width, y2: y1 + fullHeight }));
    }
  },
);
