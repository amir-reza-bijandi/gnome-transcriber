/**
 * Schedules when each part of the live preview becomes visible. Text that survives a transcript
 * revision keeps its schedule, so only new or rewritten words animate.
 * Pure TypeScript (no gi://* imports).
 */

export interface RevealSegment {
  text: string;
  /** 0 (just arrived, or not yet due) to 1 (at rest). */
  progress: number;
  draft: boolean;
}

export const REVEAL_STYLES = ['none', 'fade', 'rise', 'wipe', 'highlight', 'typewriter'] as const;

export type RevealStyle = (typeof REVEAL_STYLES)[number];

interface Unit {
  text: string;
  start: number;
  duration: number;
}

/** How long each part animates, and how long after the previous one it starts. */
const TIMING: Record<RevealStyle, { duration: number; stagger: number }> = {
  none: { duration: 1, stagger: 0 },
  fade: { duration: 240, stagger: 40 },
  rise: { duration: 220, stagger: 40 },
  wipe: { duration: 200, stagger: 70 },
  // Words appear at once and only their color settles, so nothing lags behind.
  highlight: { duration: 700, stagger: 0 },
  typewriter: { duration: 1, stagger: 30 },
};
/** Upper bound on how far the display may fall behind the transcript. */
const MAX_DELAY_MS = 400;
const PROGRESS_STEPS = 20;

const graphemes = new Intl.Segmenter();

export class TextReveal {
  private units: Unit[] = [];
  private draftIndex = 0;
  private endTime = 0;

  update(committed: string, draft: string, now: number, style: RevealStyle): void {
    const head = committed.replace(/\s+/g, ' ').trim();
    const tail = draft.replace(/\s+/g, ' ').trim();
    const separator = head && tail ? ' ' : '';
    const next = Array.from(graphemes.segment(head + separator + tail), (part) => part.segment);
    const previous = this.units;

    let prefix = 0;
    const shared = Math.min(previous.length, next.length);
    while (prefix < shared && previous[prefix]!.text === next[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < shared - prefix &&
      previous[previous.length - 1 - suffix]!.text === next[next.length - 1 - suffix]
    ) {
      suffix++;
    }

    const changedEnd = next.length - suffix;
    // A slot is what appears at once: a whole word, or a single letter when typing.
    const startsSlot = (i: number): boolean =>
      style === 'typewriter' || (next[i] !== ' ' && next[i - 1] === ' ');
    let slots = 1;
    for (let i = prefix + 1; i < changedEnd; i++) {
      if (startsSlot(i)) {
        slots++;
      }
    }
    // New text queues behind what is still waiting, without exceeding the delay bound.
    const base = Math.max(now, previous[prefix - 1]?.start ?? now);
    const { duration, stagger } = TIMING[style];
    const step = Math.min(stagger, Math.max(0, now + MAX_DELAY_MS - base) / slots);

    let slot = 0;
    this.units = next.map((text, i) => {
      if (i < prefix) {
        return previous[i]!;
      }
      if (i >= changedEnd) {
        return previous[previous.length - next.length + i]!;
      }
      if (i > prefix && startsSlot(i)) {
        slot++;
      }
      return { text, start: style === 'none' ? -Infinity : base + slot * step, duration };
    });
    this.draftIndex = tail
      ? this.units.length - Array.from(graphemes.segment(tail)).length
      : next.length;
    this.endTime = this.units.reduce((end, unit) => Math.max(end, unit.start + unit.duration), 0);
  }

  reset(): void {
    this.units = [];
    this.draftIndex = 0;
    this.endTime = 0;
  }

  isAnimating(now: number): boolean {
    return now < this.endTime;
  }

  /** The whole text as runs of equal appearance; hidden text is included to keep wrapping stable. */
  segments(now: number): RevealSegment[] {
    const runs: RevealSegment[] = [];
    this.units.forEach((unit, i) => {
      const elapsed = Math.max(0, Math.min(1, (now - unit.start) / unit.duration));
      const progress = Math.round(elapsed * PROGRESS_STEPS) / PROGRESS_STEPS;
      const draft = i >= this.draftIndex;
      const last = runs[runs.length - 1];
      if (last && last.progress === progress && last.draft === draft) {
        last.text += unit.text;
      } else {
        runs.push({ text: unit.text, progress, draft });
      }
    });
    return runs;
  }
}
