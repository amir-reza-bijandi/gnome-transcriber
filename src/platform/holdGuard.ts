export interface HoldTimerAdapter {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(id: number): void;
}

export interface HoldGuardOptions {
  acquireModal: () => boolean;
  releaseModal: () => void;
  onStart: (invertPostProcess: boolean) => void;
  onStop: () => void;
  onCancel: () => void;
  maxDurationMs: () => number;
  timers?: HoldTimerAdapter;
}

const DEFAULT_TIMERS: HoldTimerAdapter = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs) as unknown as number,
  clearTimeout: (id) => {
    globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  },
};

/**
 * Pure TypeScript Push-to-Talk modal grab & safety-timeout guard.
 * Guarantees that the GNOME Shell modal grab is always released BEFORE stopping/cancelling
 * (so target Wayland window focus settles before paste), even if KEY_RELEASE never arrives
 * or the extension is destroyed mid-hold.
 */
export class HoldGuard {
  private readonly acquireModal: () => boolean;
  private readonly releaseModal: () => void;
  private readonly onStart: (invertPostProcess: boolean) => void;
  private readonly onStop: () => void;
  private readonly onCancel: () => void;
  private readonly maxDurationMs: () => number;
  private readonly timers: HoldTimerAdapter;

  private active = false;
  private modalHeld = false;
  private destroyed = false;
  private safetyTimerId: number | null = null;

  constructor(options: HoldGuardOptions) {
    this.acquireModal = options.acquireModal;
    this.releaseModal = options.releaseModal;
    this.onStart = options.onStart;
    this.onStop = options.onStop;
    this.onCancel = options.onCancel;
    this.maxDurationMs = options.maxDurationMs;
    this.timers = options.timers ?? DEFAULT_TIMERS;
  }

  isActive(): boolean {
    return this.active;
  }

  isModalHeld(): boolean {
    return this.modalHeld;
  }

  begin(invertPostProcess = false): boolean {
    if (this.destroyed || this.active) {
      return false;
    }

    if (!this.acquireModal()) {
      return false;
    }

    this.active = true;
    this.modalHeld = true;

    const timeoutMs = Math.max(1_000, this.maxDurationMs());
    this.safetyTimerId = this.timers.setTimeout(() => {
      // Clear ID before finishing so GLib.Source.remove is not called on an expiring source.
      this.safetyTimerId = null;
      this.finish('stop');
    }, timeoutMs);

    try {
      this.onStart(invertPostProcess);
    } catch (err) {
      this.clearSafetyTimer();
      this.active = false;
      this.releaseModalIdempotent();
      throw err;
    }

    return true;
  }

  handleKeyRelease(): void {
    if (!this.active) {
      return;
    }
    this.finish('stop');
  }

  handleCancel(): void {
    if (!this.active) {
      return;
    }
    this.finish('cancel');
  }

  /**
   * Releases any held modal and clears the safety timer without triggering onStop/onCancel.
   * Used when the recording session terminates externally (e.g. worker error or panel stop).
   */
  releaseOnly(): void {
    this.clearSafetyTimer();
    this.active = false;
    this.releaseModalIdempotent();
  }

  /**
   * Idempotently releases any held modal and cancels any pending safety timer.
   */
  destroy(): void {
    this.destroyed = true;
    this.clearSafetyTimer();
    this.active = false;
    this.releaseModalIdempotent();
  }

  private finish(action: 'stop' | 'cancel'): void {
    this.clearSafetyTimer();
    this.active = false;
    // Always release modal BEFORE invoking onStop/onCancel so focus returns to the target window.
    this.releaseModalIdempotent();

    if (action === 'stop') {
      this.onStop();
    } else {
      this.onCancel();
    }
  }

  private clearSafetyTimer(): void {
    if (this.safetyTimerId !== null) {
      const id = this.safetyTimerId;
      this.safetyTimerId = null;
      this.timers.clearTimeout(id);
    }
  }

  private releaseModalIdempotent(): void {
    if (!this.modalHeld) {
      return;
    }
    this.modalHeld = false;
    this.releaseModal();
  }
}
