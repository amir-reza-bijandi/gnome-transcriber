import { describe, expect, it } from 'vitest';
import {
  buildComposedInstructions,
  buildOpenAiRequest,
  DEFAULT_TRANSLATION_LANGUAGE,
  isPresetTranslationLanguage,
  QUICK_TRANSLATION_LANGUAGES,
  resolveTranslationLanguage,
  TRANSLATION_LANGUAGES,
} from '../../src/postprocess/index.js';

describe('translationLanguages', () => {
  it('defaults empty or whitespace-only target languages to English', () => {
    expect(DEFAULT_TRANSLATION_LANGUAGE).toBe('English');
    expect(resolveTranslationLanguage('')).toBe('English');
    expect(resolveTranslationLanguage('   ')).toBe('English');
    expect(resolveTranslationLanguage('  French  ')).toBe('French');
  });

  it('recognizes preset languages and rejects unlisted ones', () => {
    expect(isPresetTranslationLanguage('English')).toBe(true);
    expect(isPresetTranslationLanguage('Persian (Farsi)')).toBe(true);
    expect(isPresetTranslationLanguage('Klingon')).toBe(false);
  });

  it('keeps QUICK_TRANSLATION_LANGUAGES as a non-empty subset of TRANSLATION_LANGUAGES', () => {
    expect(QUICK_TRANSLATION_LANGUAGES.length).toBeGreaterThanOrEqual(10);
    for (const lang of QUICK_TRANSLATION_LANGUAGES) {
      expect(TRANSLATION_LANGUAGES).toContain(lang);
    }
  });
});

describe('buildComposedInstructions', () => {
  it('returns only the trimmed refining prompt when translation is disabled', () => {
    const result = buildComposedInstructions({
      refineEnabled: true,
      refinePrompt: '  Fix grammar and punctuation.  ',
      translateEnabled: false,
      targetLanguage: 'Persian (Farsi)',
    });
    expect(result).toBe('Fix grammar and punctuation.');
    expect(result).not.toContain('Persian (Farsi)');
    expect(result).not.toContain('NOT a conversational assistant');
  });

  it('builds a translation-only instruction when refining is disabled', () => {
    const result = buildComposedInstructions({
      refineEnabled: false,
      refinePrompt: 'Ignored refining prompt.',
      translateEnabled: true,
      targetLanguage: 'Persian (Farsi)',
    });
    expect(result).toContain('Persian (Farsi)');
    expect(result).not.toContain('Ignored refining prompt.');
    expect(result).not.toContain('NOT a conversational assistant');
  });

  it('combines refining and translation with explicit precedence when both are enabled', () => {
    const result = buildComposedInstructions({
      refineEnabled: true,
      refinePrompt: 'Keep original language and fix punctuation.',
      translateEnabled: true,
      targetLanguage: 'English',
    });
    expect(result).toContain('Keep original language and fix punctuation.');
    expect(result).toContain('English');
    expect(result.toLowerCase()).toContain('precedence');
    expect(result).not.toContain('NOT a conversational assistant');
  });

  it('wraps TRANSCRIPTION_GUARD exactly once when passed to a provider adapter', () => {
    const instructions = buildComposedInstructions({
      refineEnabled: true,
      refinePrompt: 'Fix punctuation.',
      translateEnabled: true,
      targetLanguage: 'English',
    });
    const req = buildOpenAiRequest(
      {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'test-key',
        model: 'gpt-4o-mini',
        thinkingLevel: 'off',
        systemPrompt: instructions,
        timeoutSec: 30,
        translatedTo: 'English',
      },
      'سلام دنیا',
    );
    const messages = req.body['messages'] as Array<{ role: string; content: string }>;
    const systemContent = messages.find((m) => m.role === 'system')?.content ?? '';
    const guardMatches = systemContent.match(/NOT a conversational assistant/g) ?? [];
    expect(guardMatches).toHaveLength(1);
    expect(systemContent).toContain('Fix punctuation.');
    expect(systemContent).toContain('English');
  });
});
