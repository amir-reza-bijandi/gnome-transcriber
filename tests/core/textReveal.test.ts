import { describe, expect, it } from 'vitest';
import { TextReveal } from '../../src/core/textReveal.js';

const visibleText = (reveal: TextReveal, now: number): string =>
  reveal
    .segments(now)
    .filter((segment) => segment.opacity === 1)
    .map((segment) => segment.text)
    .join('');

describe('TextReveal', () => {
  it('keeps already shown words visible when the draft is revised', () => {
    const reveal = new TextReveal();
    reveal.update('', 'hello word', 0, 'words');
    reveal.update('', 'hello world again', 1000, 'words');

    expect(visibleText(reveal, 1000)).toBe('hello wor');
    expect(visibleText(reveal, 2000)).toBe('hello world again');
    expect(reveal.isAnimating(2000)).toBe(false);
  });

  it('does not fade a word again when it moves from draft to committed', () => {
    const reveal = new TextReveal();
    reveal.update('', 'سلام', 0, 'words');
    reveal.update('سلام', 'دنیا', 1000, 'words');

    const [first] = reveal.segments(1000);
    expect(first).toEqual({ text: 'سلام', opacity: 1, draft: false });
    expect(reveal.segments(1000).at(-1)?.draft).toBe(true);
  });

  it('bounds the delay when many words arrive in quick succession', () => {
    const reveal = new TextReveal();
    let text = '';
    for (let now = 0; now <= 500; now += 100) {
      text += ' one two three four five six';
      reveal.update(text, '', now, 'words');
    }

    expect(reveal.isAnimating(500 + 400 + 240)).toBe(false);
  });

  it('shows everything at once when animation is off', () => {
    const reveal = new TextReveal();
    reveal.update('a few words', 'more', 0, 'none');

    expect(visibleText(reveal, 0)).toBe('a few words more');
  });

  it('types letters one at a time without splitting combined characters', () => {
    const reveal = new TextReveal();
    reveal.update('', 'بَه 👨‍👩‍👧', 0, 'typewriter');

    expect(visibleText(reveal, 1)).toBe('بَ');
    expect(visibleText(reveal, 31)).toBe('بَه');
    expect(visibleText(reveal, 1000)).toBe('بَه 👨‍👩‍👧');
  });
});
