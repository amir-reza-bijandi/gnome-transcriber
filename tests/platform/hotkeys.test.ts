import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HoldGuard } from '../../src/platform/holdGuard.js';

describe('HoldGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createHarness(maxDurationMs = 5_000, acquireResult = true) {
    const events: string[] = [];
    const acquireModal = vi.fn(() => {
      events.push('acquireModal');
      return acquireResult;
    });
    const releaseModal = vi.fn(() => {
      events.push('releaseModal');
    });
    const onStart = vi.fn((invert: boolean) => {
      events.push(`onStart:${invert}`);
    });
    const onStop = vi.fn(() => {
      events.push('onStop');
    });
    const onCancel = vi.fn(() => {
      events.push('onCancel');
    });

    const guard = new HoldGuard({
      acquireModal,
      releaseModal,
      onStart,
      onStop,
      onCancel,
      maxDurationMs: () => maxDurationMs,
    });

    return { guard, events, acquireModal, releaseModal, onStart, onStop, onCancel };
  }

  it('releases modal before calling onStop on normal key release', () => {
    const { guard, events, releaseModal, onStop } = createHarness();

    expect(guard.begin(false)).toBe(true);
    expect(guard.isActive()).toBe(true);
    expect(guard.isModalHeld()).toBe(true);

    guard.handleKeyRelease();

    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(events).toEqual(['acquireModal', 'onStart:false', 'releaseModal', 'onStop']);

    // Duplicate key release is a no-op
    guard.handleKeyRelease();
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    // Safety timer was cleared
    vi.advanceTimersByTime(10_000);
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('forwards invertPostProcess flag to onStart', () => {
    const { guard, onStart } = createHarness();

    expect(guard.begin(true)).toBe(true);
    expect(onStart).toHaveBeenCalledWith(true);

    guard.destroy();
  });

  it('calls releaseModal before onStop when safety timeout fires without KEY_RELEASE', () => {
    const { guard, events, releaseModal, onStop } = createHarness(3_000);

    expect(guard.begin(false)).toBe(true);
    vi.advanceTimersByTime(2_999);
    expect(releaseModal).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(events).toEqual(['acquireModal', 'onStart:false', 'releaseModal', 'onStop']);

    // Subsequent destroy and late key release remain idempotent
    guard.handleKeyRelease();
    guard.destroy();
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('calls releaseModal before onCancel when cancelled', () => {
    const { guard, events, onStop, onCancel } = createHarness();

    expect(guard.begin(false)).toBe(true);
    guard.handleCancel();

    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(events).toEqual(['acquireModal', 'onStart:false', 'releaseModal', 'onCancel']);
    expect(onStop).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('releases modal idempotently on destroy and prevents further begins', () => {
    const { guard, acquireModal, releaseModal, onStop, onCancel } = createHarness(4_000);

    expect(guard.begin(false)).toBe(true);
    guard.destroy();
    guard.destroy();

    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Safety timer was cancelled by destroy
    vi.advanceTimersByTime(10_000);
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();

    // Cannot begin after destroy
    expect(guard.begin(false)).toBe(false);
    expect(acquireModal).toHaveBeenCalledTimes(1);
  });

  it('does not start recording or hold modal when acquireModal fails', () => {
    const { guard, onStart, releaseModal, onStop } = createHarness(3_000, false);

    expect(guard.begin(false)).toBe(false);
    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(releaseModal).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('releases modal and clears timer if onStart throws', () => {
    const releaseModal = vi.fn();
    const onStop = vi.fn();
    const guard = new HoldGuard({
      acquireModal: () => true,
      releaseModal,
      onStart: () => {
        throw new Error('worker failed');
      },
      onStop,
      onCancel: vi.fn(),
      maxDurationMs: () => 2_000,
    });

    expect(() => guard.begin(false)).toThrow('worker failed');
    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(releaseModal).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('supports releaseOnly for external session termination without invoking onStop or onCancel', () => {
    const { guard, releaseModal, onStop, onCancel } = createHarness(5_000);

    expect(guard.begin(false)).toBe(true);
    guard.releaseOnly();

    expect(guard.isActive()).toBe(false);
    expect(guard.isModalHeld()).toBe(false);
    expect(releaseModal).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('ignores re-entrant begin calls while already active', () => {
    const { guard, acquireModal, onStart } = createHarness();

    expect(guard.begin(false)).toBe(true);
    expect(guard.begin(true)).toBe(false);
    expect(acquireModal).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledTimes(1);

    guard.destroy();
  });
});
