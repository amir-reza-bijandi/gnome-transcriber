import { describe, expect, it } from 'vitest';
import {
  buildAnthropicRequest,
  buildComposedInstructions,
  buildGeminiRequest,
  buildOpenAiRequest,
  DEFAULT_TRANSLATION_LANGUAGE,
  isPresetTranslationLanguage,
  QUICK_TRANSLATION_LANGUAGES,
  resolvePostProcessRequestConfig,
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

  it('wraps TRANSCRIPTION_GUARD exactly once across OpenAI, Gemini, and Anthropic adapters', () => {
    const instructions = buildComposedInstructions({
      refineEnabled: true,
      refinePrompt: 'Fix punctuation.',
      translateEnabled: true,
      targetLanguage: 'English',
    });
    const baseCfg = {
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      model: 'test-model',
      thinkingLevel: 'off' as const,
      systemPrompt: instructions,
      timeoutSec: 30,
      translatedTo: 'English',
    };

    const openAiReq = buildOpenAiRequest({ ...baseCfg, provider: 'openai' }, 'سلام دنیا');
    const openAiMessages = openAiReq.body['messages'] as Array<{ role: string; content: string }>;
    const openAiSystem = openAiMessages.find((m) => m.role === 'system')?.content ?? '';
    expect(openAiSystem.match(/NOT a conversational assistant/g) ?? []).toHaveLength(1);
    expect(openAiSystem).toContain('Fix punctuation.');
    expect(openAiSystem).toContain('English');

    const geminiReq = buildGeminiRequest({ ...baseCfg, provider: 'gemini' }, 'سلام دنیا');
    const geminiSystem =
      (geminiReq.body['systemInstruction'] as { parts: Array<{ text: string }> }).parts[0]?.text ??
      '';
    expect(geminiSystem.match(/NOT a conversational assistant/g) ?? []).toHaveLength(1);
    expect(geminiSystem).toContain('English');

    const anthropicReq = buildAnthropicRequest({ ...baseCfg, provider: 'anthropic' }, 'سلام دنیا');
    const anthropicSystem = (anthropicReq.body['system'] as string) ?? '';
    expect(anthropicSystem.match(/NOT a conversational assistant/g) ?? []).toHaveLength(1);
    expect(anthropicSystem).toContain('English');
  });
});

describe('resolvePostProcessRequestConfig', () => {
  const providerPresetsJson = JSON.stringify([
    {
      id: 'p1',
      name: 'OpenRouter',
      provider: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'gpt-4o-mini',
      thinkingLevel: 'off',
    },
  ]);

  const promptsJson = JSON.stringify([
    { id: 'clean', name: 'Clean Dictation', prompt: 'Fix punctuation.' },
  ]);

  it('succeeds in Translation-only mode even when no prompt presets exist', () => {
    const cfg = resolvePostProcessRequestConfig({
      providerPresetsJson,
      activeProviderPresetId: 'p1',
      promptsJson: '[]',
      activePromptId: '',
      refineEnabled: false,
      translateEnabled: true,
      targetLanguage: 'English',
      apiKey: 'sk-test',
      timeoutSec: 30,
    });

    expect(cfg.translatedTo).toBe('English');
    expect(cfg.promptPresetName).toBeUndefined();
    expect(cfg.systemPrompt).toContain('English');
  });

  it('falls back to Refining when both switches are off (manual History post-process)', () => {
    const cfg = resolvePostProcessRequestConfig({
      providerPresetsJson,
      activeProviderPresetId: 'p1',
      promptsJson,
      activePromptId: 'clean',
      refineEnabled: false,
      translateEnabled: false,
      targetLanguage: 'French',
      apiKey: 'sk-test',
      timeoutSec: 30,
    });

    expect(cfg.promptPresetName).toBe('Clean Dictation');
    expect(cfg.translatedTo).toBeUndefined();
    expect(cfg.systemPrompt).toBe('Fix punctuation.');
  });

  it('combines Refining and Translation when both switches are on', () => {
    const cfg = resolvePostProcessRequestConfig({
      providerPresetsJson,
      activeProviderPresetId: 'p1',
      promptsJson,
      activePromptId: 'clean',
      refineEnabled: true,
      translateEnabled: true,
      targetLanguage: 'German',
      apiKey: 'sk-test',
      timeoutSec: 30,
    });

    expect(cfg.promptPresetName).toBe('Clean Dictation');
    expect(cfg.translatedTo).toBe('German');
    expect(cfg.systemPrompt).toContain('Fix punctuation.');
    expect(cfg.systemPrompt).toContain('German');
  });
});
