import { describe, expect, it } from 'vitest';
import { SUBMENU_ANIMATION_MS, easeOutExpo, snappedHeight } from '../../src/ui/subMenuMotion.js';

describe('easeOutExpo', () => {
  it('matches Clutter EASE_OUT_EXPO at the endpoints', () => {
    expect(easeOutExpo(0)).toBe(0);
    expect(easeOutExpo(1)).toBe(1);
  });

  it('clamps progress outside [0, 1]', () => {
    expect(easeOutExpo(-0.5)).toBe(0);
    expect(easeOutExpo(1.5)).toBe(1);
  });

  it('is monotonic and front-loaded', () => {
    expect(easeOutExpo(0.5)).toBeCloseTo(1 - 2 ** -5, 10);
    let prev = 0;
    for (let i = 1; i <= 100; i++) {
      const v = easeOutExpo(i / 100);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
});

describe('snappedHeight', () => {
  it('always returns whole pixels', () => {
    for (let i = 0; i <= 60; i++) {
      const h = snappedHeight(0, 173, i / 60);
      expect(Number.isInteger(h)).toBe(true);
    }
  });

  it('lands exactly on the endpoints', () => {
    expect(snappedHeight(0, 173.6, 0)).toBe(0);
    expect(snappedHeight(0, 173.6, 1)).toBe(174);
    expect(snappedHeight(173.6, 0, 1)).toBe(0);
  });

  it('interpolates from an interrupted height in either direction', () => {
    expect(snappedHeight(80, 200, 0)).toBe(80);
    expect(snappedHeight(80, 0, 0.5)).toBe(Math.round(80 - 80 * easeOutExpo(0.5)));
  });

  it('uses the stock GNOME submenu duration', () => {
    expect(SUBMENU_ANIMATION_MS).toBe(250);
  });
});
