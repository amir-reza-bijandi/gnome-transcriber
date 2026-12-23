import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

/**
 * Clips a wrapping label to its last `maxLines` lines, so older lines scroll off the top
 * as text is appended.
 */
export const PreviewViewport = GObject.registerClass(
  class TranscriberPreviewViewport extends St.Widget {
    private label: St.Label | null = null;
    private maxLines = 1;

    setLabel(label: St.Label): void {
      this.label = label;
      this.clip_to_allocation = true;
      this.add_child(label);
    }

    setMaxLines(maxLines: number): void {
      this.maxLines = maxLines;
      this.queue_relayout();
    }

    override vfunc_get_preferred_width(forHeight: number): [number, number] {
      return this.label?.get_preferred_width(forHeight) ?? [0, 0];
    }

    override vfunc_get_preferred_height(forWidth: number): [number, number] {
      if (!this.label) {
        return [0, 0];
      }
      const [, fullHeight] = this.label.get_preferred_height(forWidth);
      // ClutterText lays out in device pixels, so the wrap width has to be scaled to match.
      const layout = this.label.clutter_text.get_layout().copy();
      if (forWidth >= 0) {
        layout.set_width(Math.round(forWidth * this.get_resource_scale() * Pango.SCALE));
      }
      const hiddenLines = layout.get_line_count() - this.maxLines;
      if (hiddenLines <= 0) {
        return [fullHeight, fullHeight];
      }

      const iter = layout.get_iter();
      for (let line = 0; line < hiddenLines; line++) {
        iter.next_line();
      }
      const [firstVisibleY] = iter.get_line_yrange();
      const [, layoutHeight] = layout.get_size();
      const height = Math.round(fullHeight * (1 - firstVisibleY / layoutHeight));
      return [height, height];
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
      this.label.allocate(
        new Clutter.ActorBox({ x1: 0, y1: height - fullHeight, x2: width, y2: height }),
      );
    }
  },
);
