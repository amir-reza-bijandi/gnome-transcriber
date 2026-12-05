import { describe, expect, it } from 'vitest';
import {
  AudioDuckingStateMachine,
  DUCK_FADE_DURATION_MS,
  DUCK_TICK_INTERVAL_MS,
  MANUAL_OVERRIDE_TOLERANCE,
  START_CUE_DUCK_DELAY_MS,
  clampDuckVolumePercent,
  easeInOutCubic,
  shouldDuckStream,
} from '../../src/core/audioDucking.js';

const MAX_NORM = 65536;

describe('audioDucking', () => {
  it('exports expected timing constants and clamping/easing helpers', () => {
    expect(DUCK_FADE_DURATION_MS).toBe(250);
    expect(DUCK_TICK_INTERVAL_MS).toBe(16);
    expect(START_CUE_DUCK_DELAY_MS).toBe(120);
    expect(MANUAL_OVERRIDE_TOLERANCE).toBe(0.02);

    expect(clampDuckVolumePercent(-10)).toBe(0);
    expect(clampDuckVolumePercent(0)).toBe(0);
    expect(clampDuckVolumePercent(15.6)).toBe(16);
    expect(clampDuckVolumePercent(150)).toBe(100);
    expect(clampDuckVolumePercent(Number.NaN)).toBe(15);

    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(0.5)).toBe(0.5);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.25)).toBeCloseTo(0.0625, 5);
    expect(easeInOutCubic(0.75)).toBeCloseTo(0.9375, 5);
  });

  it('smoothly fades down to target cap and back up to savedVolume', () => {
    const sm = new AudioDuckingStateMachine();
    const initial = 52429; // ~80%
    const expectedTarget = Math.round(0.15 * MAX_NORM); // 9830

    expect(sm.getPhase()).toBe('idle');
    expect(sm.beginDuck(initial, MAX_NORM, 15)).toBe(true);
    expect(sm.getPhase()).toBe('fading_down');

    let current = initial;
    const mid = sm.step(125, current);
    expect(mid).toBe(Math.round((initial + expectedTarget) / 2));
    current = mid!;
    expect(sm.getPhase()).toBe('fading_down');

    const finalDown = sm.step(125, current);
    expect(finalDown).toBe(expectedTarget);
    current = finalDown!;
    expect(sm.getPhase()).toBe('ducked');

    // Stepping while ducked is a no-op
    expect(sm.step(16, current)).toBeNull();

    // Restore smoothly back to savedVolume
    expect(sm.beginRestore(current, MAX_NORM)).toBe(true);
    expect(sm.getPhase()).toBe('fading_up');

    const midUp = sm.step(125, current);
    expect(midUp).toBe(Math.round((expectedTarget + initial) / 2));
    current = midUp!;

    const finalUp = sm.step(125, current);
    expect(finalUp).toBe(initial);
    expect(sm.getPhase()).toBe('idle');
  });

  it('skips ducking when already at or below target cap, or on invalid inputs', () => {
    const sm = new AudioDuckingStateMachine();
    const low = Math.round(0.1 * MAX_NORM);

    expect(sm.beginDuck(low, MAX_NORM, 15)).toBe(false);
    expect(sm.getPhase()).toBe('idle');

    expect(sm.beginDuck(Math.round(0.15 * MAX_NORM), MAX_NORM, 15)).toBe(false);
    expect(sm.getPhase()).toBe('idle');

    expect(sm.beginDuck(50000, 0, 15)).toBe(false);
    expect(sm.beginDuck(Number.NaN, MAX_NORM, 15)).toBe(false);
    expect(sm.beginDuck(50000, Number.POSITIVE_INFINITY, 15)).toBe(false);
    expect(sm.getPhase()).toBe('idle');
  });

  it('supports ducking all the way to 0% and clamps out-of-range percents', () => {
    const sm = new AudioDuckingStateMachine();
    expect(sm.beginDuck(40000, MAX_NORM, -5)).toBe(true);
    expect(sm.step(250, 40000)).toBe(0);
    expect(sm.getPhase()).toBe('ducked');
    expect(sm.restoreImmediately(0, MAX_NORM)).toBe(40000);
    expect(sm.getPhase()).toBe('idle');
  });

  it('preserves original savedVolume on rapid re-trigger during fading_up', () => {
    const sm = new AudioDuckingStateMachine();
    const original = 52429;
    expect(sm.beginDuck(original, MAX_NORM, 15)).toBe(true);
    let current = sm.step(250, original)!;
    expect(sm.getPhase()).toBe('ducked');

    expect(sm.beginRestore(current, MAX_NORM)).toBe(true);
    current = sm.step(125, current)!; // halfway back up
    expect(sm.getPhase()).toBe('fading_up');

    // Rapid restart while fading_up
    expect(sm.beginDuck(current, MAX_NORM, 15)).toBe(true);
    expect(sm.getPhase()).toBe('fading_down');
    current = sm.step(250, current)!;
    expect(current).toBe(Math.round(0.15 * MAX_NORM));

    // Restoring now must return to original (52429), not the mid-fade volume
    expect(sm.restoreImmediately(current, MAX_NORM)).toBe(original);
    expect(sm.getPhase()).toBe('idle');
  });

  it('aborts ducking and restore when user manually overrides volume', () => {
    // Override during fading_down
    const sm1 = new AudioDuckingStateMachine();
    sm1.beginDuck(52429, MAX_NORM, 15);
    const first = sm1.step(60, 52429)!;
    const manualJump = first + Math.round(MAX_NORM * 0.1);
    expect(sm1.step(60, manualJump)).toBeNull();
    expect(sm1.getPhase()).toBe('idle');

    // Override while ducked
    const sm2 = new AudioDuckingStateMachine();
    sm2.beginDuck(52429, MAX_NORM, 15);
    const duckedVol = sm2.step(250, 52429)!;
    const userAdjusted = duckedVol + Math.round(MAX_NORM * 0.2);
    expect(sm2.beginRestore(userAdjusted, MAX_NORM)).toBe(false);
    expect(sm2.getPhase()).toBe('idle');

    // Override during fading_up
    const sm3 = new AudioDuckingStateMachine();
    sm3.beginDuck(52429, MAX_NORM, 15);
    const d3 = sm3.step(250, 52429)!;
    sm3.beginRestore(d3, MAX_NORM);
    const midUp = sm3.step(100, d3)!;
    expect(sm3.step(100, midUp - Math.round(MAX_NORM * 0.15))).toBeNull();
    expect(sm3.getPhase()).toBe('idle');

    // Override before restoreImmediately
    const sm4 = new AudioDuckingStateMachine();
    sm4.beginDuck(52429, MAX_NORM, 15);
    const d4 = sm4.step(250, 52429)!;
    expect(sm4.restoreImmediately(d4 + Math.round(MAX_NORM * 0.1), MAX_NORM)).toBeNull();
    expect(sm4.getPhase()).toBe('idle');
  });

  it('returns null from restoreImmediately when idle', () => {
    const sm = new AudioDuckingStateMachine();
    expect(sm.restoreImmediately(50000, MAX_NORM)).toBeNull();
    expect(sm.beginRestore(50000, MAX_NORM)).toBe(false);
  });

  it('reports isRestoring() only while actively fading volume back up', () => {
    const sm = new AudioDuckingStateMachine();
    expect(sm.isRestoring()).toBe(false);

    sm.beginDuck(52429, MAX_NORM, 15);
    expect(sm.isRestoring()).toBe(false);

    const ducked = sm.step(250, 52429)!;
    expect(sm.isRestoring()).toBe(false);

    sm.beginRestore(ducked, MAX_NORM);
    expect(sm.isRestoring()).toBe(true);

    const midUp = sm.step(125, ducked)!;
    expect(sm.isRestoring()).toBe(true);

    sm.step(125, midUp);
    expect(sm.isRestoring()).toBe(false);
  });

  it('filters out event streams, GNOME Shell, and muted streams from per-stream ducking', () => {
    expect(
      shouldDuckStream({ isEventStream: false, applicationId: 'firefox', isMuted: false }),
    ).toBe(true);
    expect(shouldDuckStream({ isEventStream: false, applicationId: null, isMuted: false })).toBe(
      true,
    );
    expect(
      shouldDuckStream({ isEventStream: true, applicationId: 'org.gnome.Shell', isMuted: false }),
    ).toBe(false);
    expect(
      shouldDuckStream({ isEventStream: false, applicationId: 'org.gnome.Shell', isMuted: false }),
    ).toBe(false);
    expect(shouldDuckStream({ isEventStream: true, applicationId: null, isMuted: false })).toBe(
      false,
    );
    expect(
      shouldDuckStream({ isEventStream: false, applicationId: 'spotify', isMuted: true }),
    ).toBe(false);
  });
});
