import { describe, expect, it } from 'vitest';
import {
  formatHistoryProviderMeta,
  getHistoryBadge,
  getHistoryPostProcessAction,
  getHistoryProcessedPaneTitle,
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
  it('distinguishes step-specific, legacy Post-processed, Raw, Post-process failed, and Failed badges', () => {
    expect(
      getHistoryBadge(
        makeEntry({
          status: 'ok',
          processedText: 'Hello world.',
          promptPresetName: 'Clean Dictation',
        }),
      ),
    ).toEqual({
      label: 'Refined',
      cssClass: 'success',
    });

    expect(
      getHistoryBadge(
        makeEntry({
          status: 'ok',
          processedText: 'Bonjour le monde.',
          translatedTo: 'French',
        }),
      ),
    ).toEqual({
      label: 'Translated',
      cssClass: 'success',
    });

    expect(
      getHistoryBadge(
        makeEntry({
          status: 'ok',
          processedText: 'Bonjour.',
          promptPresetName: 'Concise',
          translatedTo: 'French',
        }),
      ),
    ).toEqual({
      label: 'Refined & Translated',
      cssClass: 'success',
    });

    expect(getHistoryBadge(makeEntry({ status: 'ok', processedText: 'Hello world.' }))).toEqual({
      label: 'Post-processed',
      cssClass: 'success',
    });

    expect(
      getHistoryBadge(
        makeEntry({
          status: 'ok',
          processedText: 'Hello world.',
          promptPresetName: '   ',
          translatedTo: '',
        }),
      ),
    ).toEqual({
      label: 'Post-processed',
      cssClass: 'success',
    });

    expect(getHistoryBadge(makeEntry({ status: 'ok' }))).toEqual({
      label: 'Raw',
      cssClass: 'dim-label',
    });

    expect(
      getHistoryBadge(
        makeEntry({
          status: 'ok',
          promptPresetName: 'Clean Dictation',
          translatedTo: 'English',
        }),
      ),
    ).toEqual({
      label: 'Raw',
      cssClass: 'dim-label',
    });

    expect(
      getHistoryBadge(
        makeEntry({
          status: 'postprocess_failed',
          promptPresetName: 'Clean Dictation',
          translatedTo: 'English',
          error: 'HTTP 500',
        }),
      ),
    ).toEqual({
      label: 'Post-process failed',
      cssClass: 'warning',
    });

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

  it('formats provider/model, prompt preset, and translation metadata cleanly', () => {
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
          promptPresetName: 'Clean Dictation',
        }),
      ),
    ).toBe('OpenRouter (gpt-4o-mini) · Clean Dictation');

    expect(
      formatHistoryProviderMeta(
        makeEntry({
          provider: 'openai',
          model: 'gpt-4o-mini',
          providerPresetName: 'OpenRouter',
          translatedTo: 'English',
        }),
      ),
    ).toBe('OpenRouter (gpt-4o-mini) · → English');

    expect(
      formatHistoryProviderMeta(
        makeEntry({
          provider: 'openai',
          model: 'gpt-4o-mini',
          providerPresetName: 'OpenRouter',
          promptPresetName: 'Clean Dictation',
          translatedTo: 'English',
        }),
      ),
    ).toBe('OpenRouter (gpt-4o-mini) · Clean Dictation · → English');

    expect(formatHistoryProviderMeta(makeEntry({ translatedTo: 'French' }))).toBe('→ French');
    expect(formatHistoryProviderMeta(makeEntry({ promptPresetName: 'Concise' }))).toBe('Concise');
    expect(
      formatHistoryProviderMeta(makeEntry({ promptPresetName: '   ', translatedTo: '  ' })),
    ).toBeNull();
  });

  it('returns step-specific processed pane titles with legacy fallback', () => {
    expect(getHistoryProcessedPaneTitle(makeEntry({ promptPresetName: 'Clean Dictation' }))).toBe(
      'Refined',
    );
    expect(getHistoryProcessedPaneTitle(makeEntry({ translatedTo: 'English' }))).toBe('Translated');
    expect(
      getHistoryProcessedPaneTitle(
        makeEntry({ promptPresetName: 'Clean Dictation', translatedTo: 'English' }),
      ),
    ).toBe('Refined & Translated');
    expect(getHistoryProcessedPaneTitle(makeEntry())).toBe('Processed');
    expect(
      getHistoryProcessedPaneTitle(makeEntry({ promptPresetName: '  ', translatedTo: '' })),
    ).toBe('Processed');
  });
});
