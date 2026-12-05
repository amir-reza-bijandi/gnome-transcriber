import { describe, expect, it } from 'vitest';
import {
  formatHistoryProviderMeta,
  getHistoryBadge,
  getHistoryPostProcessAction,
} from '../../src/core/historyPresentation.js';
import type { HistoryEntry } from '../../src/core/types.js';

function makeEntry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: 'h-1',
    timestamp: '2026-12-05T00:00:00.000Z',
    durationMs: 1200,
    languagePack: 'en-fa',
    status: 'ok',
    rawText: 'hello world',
    ...overrides,
  };
}

describe('historyPresentation', () => {
  it('distinguishes Post-processed, Raw, Post-process failed, and Failed badges', () => {
    expect(getHistoryBadge(makeEntry({ status: 'ok', processedText: 'Hello world.' }))).toEqual({
      label: 'Post-processed',
      cssClass: 'success',
    });

    expect(getHistoryBadge(makeEntry({ status: 'ok' }))).toEqual({
      label: 'Raw',
      cssClass: 'dim-label',
    });

    expect(getHistoryBadge(makeEntry({ status: 'postprocess_failed', error: 'HTTP 500' }))).toEqual(
      {
        label: 'Post-process failed',
        cssClass: 'warning',
      },
    );

    expect(
      getHistoryBadge(
        makeEntry({ status: 'transcription_failed', rawText: '', error: 'Worker crashed' }),
      ),
    ).toEqual({
      label: 'Failed',
      cssClass: 'error',
    });
  });

  it('labels button Post-Process on raw-only, Retry Post-Processing on attempted/failed, and hides when rawText is empty', () => {
    expect(getHistoryPostProcessAction(makeEntry({ status: 'ok' }))).toEqual({
      visible: true,
      label: 'Post-Process',
    });

    expect(
      getHistoryPostProcessAction(makeEntry({ status: 'ok', processedText: 'Hello world.' })),
    ).toEqual({
      visible: true,
      label: 'Retry Post-Processing',
    });

    expect(
      getHistoryPostProcessAction(makeEntry({ status: 'postprocess_failed', error: 'Timeout' })),
    ).toEqual({
      visible: true,
      label: 'Retry Post-Processing',
    });

    expect(
      getHistoryPostProcessAction(makeEntry({ status: 'transcription_failed', rawText: '   ' })),
    ).toEqual({
      visible: false,
      label: 'Post-Process',
    });
  });

  it('formats provider/model metadata cleanly for both legacy and enriched entries', () => {
    expect(formatHistoryProviderMeta(makeEntry())).toBeNull();

    expect(
      formatHistoryProviderMeta(
        makeEntry({ provider: 'openai', model: 'gpt-4o-mini', providerPresetName: 'OpenRouter' }),
      ),
    ).toBe('OpenRouter (gpt-4o-mini)');

    expect(formatHistoryProviderMeta(makeEntry({ provider: 'gemini' }))).toBe('Gemini');
    expect(
      formatHistoryProviderMeta(makeEntry({ provider: 'anthropic', model: 'claude-3-5-haiku' })),
    ).toBe('Anthropic (claude-3-5-haiku)');

    expect(
      formatHistoryProviderMeta(
        makeEntry({
          provider: 'openai',
          model: 'gpt-4o-mini',
          providerPresetName: 'OpenRouter',
          translatedTo: 'English',
        }),
      ),
    ).toBe('OpenRouter (gpt-4o-mini) · Translated → English');

    expect(formatHistoryProviderMeta(makeEntry({ translatedTo: 'French' }))).toBe(
      'Translated → French',
    );
  });
});
