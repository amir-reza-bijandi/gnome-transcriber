import { describe, expect, it } from 'vitest';
import {
  addProviderPreset,
  cycleProviderPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  renameProviderPreset,
  resolveActiveProviderPreset,
  updateProviderPreset,
  type LegacyProviderSettings,
} from '../../src/postprocess/index.js';

const LEGACY: LegacyProviderSettings = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  thinkingLevel: 'off',
};

describe('providerPresets', () => {
  it('seeds a migrated default preset from legacy settings on empty or malformed JSON', () => {
    const fromEmpty = ensureProviderPresets('[]', LEGACY);
    expect(fromEmpty).toHaveLength(1);
    expect(fromEmpty[0]).toEqual({
      id: 'default',
      name: 'OpenAI',
      ...LEGACY,
    });

    const fromBroken = ensureProviderPresets('{bad-json', {
      ...LEGACY,
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-2.5-flash',
    });
    expect(fromBroken).toHaveLength(1);
    expect(fromBroken[0]?.id).toBe('default');
    expect(fromBroken[0]?.name).toBe('Gemini');
  });

  it('adds, renames, updates, cycles, and deletes presets safely', () => {
    const { nextJson: json1, created: openrouter } = addProviderPreset(
      '[]',
      'OpenRouter',
      {
        provider: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        thinkingLevel: 'low',
      },
      LEGACY,
    );
    expect(openrouter.id).toBe('openrouter');

    const { nextJson: json2, created: duplicate } = addProviderPreset(
      json1,
      'OpenRouter',
      LEGACY,
      LEGACY,
    );
    expect(duplicate.id).toBe('openrouter-2');

    const renamedJson = renameProviderPreset(json2, duplicate.id, 'Local Ollama', LEGACY);
    const updatedJson = updateProviderPreset(
      renamedJson,
      duplicate.id,
      { baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' },
      LEGACY,
    );

    const active = resolveActiveProviderPreset(updatedJson, duplicate.id, LEGACY);
    expect(active.name).toBe('Local Ollama');
    expect(active.baseUrl).toBe('http://localhost:11434/v1');
    expect(active.model).toBe('llama3.2');

    const cycled1 = cycleProviderPreset(updatedJson, 'default', LEGACY);
    expect(cycled1.id).toBe('openrouter');
    const cycled2 = cycleProviderPreset(updatedJson, duplicate.id, LEGACY);
    expect(cycled2.id).toBe('default');

    const { nextJson: afterDelete, nextActiveId } = deleteProviderPreset(
      updatedJson,
      duplicate.id,
      duplicate.id,
      LEGACY,
    );
    expect(nextActiveId).toBe('default');
    expect(ensureProviderPresets(afterDelete, LEGACY)).toHaveLength(2);
  });

  it('refuses to delete the last remaining preset', () => {
    expect(() => deleteProviderPreset('[]', 'default', 'default', LEGACY)).toThrow();
  });
});
