import Clutter from 'gi://Clutter';
import St from 'gi://St';
import { adjustAnimationTime } from 'resource:///org/gnome/shell/misc/animationUtils.js';
import type * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { SUBMENU_ANIMATION_MS, snappedHeight } from './subMenuMotion.js';

/** Private `PopupSubMenu` members we rely on (GNOME Shell 50 popupMenu.js). */
interface SubMenuInternals {
  _arrow: Clutter.Actor;
  _activeMenuItem: { active: boolean } | null;
}

// Switching submenus can start a close and an open on the same menu box.
const widthLocks = new WeakMap<St.BoxLayout, number>();

/**
 * Replace the stock submenu height easing with a pixel-snapped one.
 *
 * Stock `PopupSubMenu.open/close` eases `actor.height` with fractional values,
 * so every frame re-lays out the whole BoxPointer menu at sub-pixel offsets
 * (visible as shake/artifacting). This keeps the stock semantics (state,
 * signals, scrollbar policy, arrow rotation, 250 ms EASE_OUT_EXPO) but drives
 * the height from a `Clutter.Timeline`, rounding to whole pixels each frame,
 * and pins the top menu's width for the duration so it cannot re-center.
 */
export function installSnappedSubMenuAnimation(item: PopupMenu.PopupSubMenuMenuItem): void {
  const subMenu = item.menu;
  const internals = subMenu as unknown as SubMenuInternals;
  const actor = subMenu.actor;
  let timeline: Clutter.Timeline | null = null;
  let pinnedBox: St.BoxLayout | null = null;

  const unpinWidth = (): void => {
    if (pinnedBox) {
      const users = widthLocks.get(pinnedBox) ?? 1;
      if (users === 1) {
        widthLocks.delete(pinnedBox);
        pinnedBox.set_width(-1);
      } else {
        widthLocks.set(pinnedBox, users - 1);
      }
      pinnedBox = null;
    }
  };

  const stopTimeline = (): void => {
    if (timeline) {
      const tl = timeline;
      timeline = null;
      tl.stop();
    }
  };

  const pinWidth = (): void => {
    if (pinnedBox) {
      return;
    }
    const box = subMenu._getTopMenu().box;
    const users = widthLocks.get(box) ?? 0;
    if (users === 0) {
      const [, naturalWidth] = box.get_preferred_width(-1);
      box.set_width(Math.ceil(Math.max(box.get_width(), naturalWidth)));
    }
    widthLocks.set(box, users + 1);
    pinnedBox = box;
  };

  const animateHeight = (from: number, to: number, animate: boolean, onDone: () => void): void => {
    stopTimeline();
    const duration = animate && actor.mapped ? adjustAnimationTime(SUBMENU_ANIMATION_MS) : 0;
    if (duration <= 0 || Math.round(from) === Math.round(to)) {
      unpinWidth();
      onDone();
      return;
    }
    pinWidth();
    actor.set_height(Math.round(from));
    const tl = new Clutter.Timeline({ actor, duration });
    tl.connect('new-frame', () => {
      actor.set_height(snappedHeight(from, to, tl.get_progress()));
    });
    tl.connect('completed', () => {
      if (timeline !== tl) {
        return;
      }
      timeline = null;
      unpinWidth();
      onDone();
    });
    timeline = tl;
    tl.start();
  };

  const rotateArrow = (angle: number, animate: boolean): void => {
    internals._arrow.ease_property('rotation-angle-z', angle, {
      duration: animate ? SUBMENU_ANIMATION_MS : 0,
      mode: Clutter.AnimationMode.EASE_OUT_EXPO,
    });
  };

  subMenu.open = (animate?: number): void => {
    if (subMenu.isOpen || subMenu.isEmpty()) {
      return;
    }
    subMenu.isOpen = true;
    subMenu.emit('open-state-changed', true);

    // If a close animation is still running, grow from the current height.
    const from = timeline !== null && actor.visible ? actor.get_height() : 0;
    actor.show();
    actor.set_height(-1);

    const needsScrollbar = subMenu._needsScrollbar();
    actor.vscrollbar_policy = needsScrollbar ? St.PolicyType.AUTOMATIC : St.PolicyType.NEVER;
    if (needsScrollbar) {
      actor.add_style_pseudo_class('scrolled');
    } else {
      actor.remove_style_pseudo_class('scrolled');
    }
    const [, naturalHeight] = actor.get_preferred_height(-1);
    let targetHeight = naturalHeight;
    if (needsScrollbar && animate) {
      // Animate the viewport up to the space available in the popup. Keep the
      // scrollbar policy in place so its width is reserved from the first frame.
      const popup = subMenu._getTopMenu().actor as St.Widget;
      const maxHeight = popup.get_theme_node().get_max_height();
      actor.set_height(0);
      const [, collapsedHeight] = popup.get_preferred_height(-1);
      targetHeight = Math.min(naturalHeight, Math.max(0, maxHeight - collapsedHeight));
    }
    animateHeight(from, targetHeight, Boolean(animate), () => {
      actor.set_height(-1);
    });
    rotateArrow(actor.text_direction === Clutter.TextDirection.RTL ? -90 : 90, Boolean(animate));
  };

  subMenu.close = (animate?: number): void => {
    if (subMenu.isOpen) {
      subMenu.isOpen = false;
      subMenu.emit('open-state-changed', false);

      if (internals._activeMenuItem) {
        internals._activeMenuItem.active = false;
      }
    } else if (animate || !timeline) {
      return;
    }

    animateHeight(actor.get_height(), 0, Boolean(animate), () => {
      actor.hide();
      actor.set_height(-1);
    });
    rotateArrow(0, Boolean(animate));
  };

  actor.connect('destroy', () => {
    stopTimeline();
    unpinWidth();
  });
}
