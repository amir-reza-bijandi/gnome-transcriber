/**
 * Schedules when each part of the live preview becomes visible. Text that survives a transcript
 * revision keeps its schedule, so only new or rewritten words animate.
 * Pure TypeScript (no gi://* imports).
 */

export interface RevealSegment {
  text: string;
  /** 0 (not yet visible) to 1 (fully visible). */
  opacity: number;
  draft: boolean;
}

interface Unit {
  text: string;
  start: number;
}

const WORD_FADE_MS = 240;
const WORD_STAGGER_MS = 40;
/** Upper bound on how far the display may fall behind the transcript. */
const MAX_DELAY_MS = 400;
const OPACITY_STEPS = 10;

const graphemes = new Intl.Segmenter();

export class TextReveal {
  private units: Unit[] = [];
  private draftIndex = 0;
  private endTime = 0;

  update(committed: string, draft: string, now: number, animate: boolean): void {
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
    let words = 0;
    for (let i = prefix; i < changedEnd; i++) {
      if (next[i] !== ' ' && (i === prefix || next[i - 1] === ' ')) {
        words++;
      }
    }
    // New words queue behind those still waiting, without exceeding the delay bound.
    const base = Math.max(now, previous[prefix - 1]?.start ?? now);
    const step = Math.min(WORD_STAGGER_MS, Math.max(0, now + MAX_DELAY_MS - base) / (words || 1));

    let word = 0;
    this.units = next.map((text, i) => {
      if (i < prefix) {
        return previous[i]!;
      }
      if (i >= changedEnd) {
        return previous[previous.length - next.length + i]!;
      }
      if (i > prefix && text !== ' ' && next[i - 1] === ' ') {
        word++;
      }
      return { text, start: animate ? base + word * step : -Infinity };
    });
    this.draftIndex = tail
      ? this.units.length - Array.from(graphemes.segment(tail)).length
      : next.length;
    this.endTime = this.units.reduce((end, unit) => Math.max(end, unit.start + WORD_FADE_MS), 0);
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
      const progress = Math.max(0, Math.min(1, (now - unit.start) / WORD_FADE_MS));
      const opacity = Math.round(progress * OPACITY_STEPS) / OPACITY_STEPS;
      const draft = i >= this.draftIndex;
      const last = runs[runs.length - 1];
      if (last && last.opacity === opacity && last.draft === draft) {
        last.text += unit.text;
      } else {
        runs.push({ text: unit.text, opacity, draft });
      }
    });
    return runs;
  }
}
