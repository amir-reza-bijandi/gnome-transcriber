/** Stock GNOME Shell `PopupSubMenu` open/close duration (ms). */
export const SUBMENU_ANIMATION_MS = 250;

/** Same curve as `Clutter.AnimationMode.EASE_OUT_EXPO`, clamped to [0, 1]. */
export function easeOutExpo(t: number): number {
  if (t <= 0) {
    return 0;
  }
  if (t >= 1) {
    return 1;
  }
  return 1 - 2 ** (-10 * t);
}

/**
 * Eased submenu height for timeline progress `t`, rounded to whole pixels so
 * every row below the submenu (and the BoxPointer border) stays pixel-aligned
 * on each frame instead of shimmering across sub-pixel offsets.
 */
export function snappedHeight(from: number, to: number, t: number): number {
  return Math.round(from + (to - from) * easeOutExpo(t));
}
