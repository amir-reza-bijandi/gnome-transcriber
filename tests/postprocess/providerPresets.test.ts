import { describe, expect, it } from 'vitest';
import {
  addProviderPreset,
  cycleProviderPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  moveProviderPreset,
  resolveActiveProviderPreset,
  updateProviderPreset,
  type LegacyProviderSettings,
} from '../../src/postprocess/index.js';

const OPENAI_TEMPLATE: LegacyProviderSettings = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  thinkingLevel: 'off',
};

describe('providerPresets', () => {
  it('returns an empty list on "[]" or malformed JSON and preserves legacy arrays', () => {
    expect(ensureProviderPresets('[]')).toEqual([]);
    expect(ensureProviderPresets('{bad-json')).toEqual([]);
    expect(resolveActiveProviderPreset('[]', '')).toBeNull();
    expect(cycleProviderPreset('[]', '')).toBeNull();

    const legacyArray = JSON.stringify([{ id: 'saved', name: 'Saved OpenAI', ...OPENAI_TEMPLATE }]);
    expect(ensureProviderPresets(legacyArray)).toHaveLength(1);
    expect(resolveActiveProviderPreset(legacyArray, 'saved')?.name).toBe('Saved OpenAI');
  });

  it('adds, updates name and fields, reorders with boundary safety, cycles, and deletes down to 0', () => {
    const { nextJson: json1, created: openrouter } = addProviderPreset('[]', 'OpenRouter', {
      provider: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      thinkingLevel: 'low',
    });
    expect(openrouter.id).toBe('openrouter');

    const { nextJson: json2, created: duplicate } = addProviderPreset(
      json1,
      'OpenRouter',
      OPENAI_TEMPLATE,
    );
    expect(duplicate.id).toBe('openrouter-2');

    const updatedJson = updateProviderPreset(json2, duplicate.id, {
      name: 'Local Ollama',
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.2',
    });
    const active = resolveActiveProviderPreset(updatedJson, duplicate.id);
    expect(active).toMatchObject({
      id: duplicate.id,
      name: 'Local Ollama',
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.2',
    });

    const movedUp = moveProviderPreset(updatedJson, duplicate.id, 'up');
    expect(ensureProviderPresets(movedUp).map((p) => p.id)).toEqual([duplicate.id, openrouter.id]);
    expect(moveProviderPreset(movedUp, duplicate.id, 'up')).toBe(movedUp);
    expect(moveProviderPreset(movedUp, openrouter.id, 'down')).toBe(movedUp);
    expect(moveProviderPreset(movedUp, 'missing', 'up')).toBe(movedUp);

    expect(cycleProviderPreset(movedUp, duplicate.id)?.id).toBe(openrouter.id);
    expect(cycleProviderPreset(movedUp, openrouter.id)?.id).toBe(duplicate.id);

    const d1 = deleteProviderPreset(movedUp, duplicate.id, duplicate.id);
    expect(d1.nextActiveId).toBe(openrouter.id);
    const d2 = deleteProviderPreset(d1.nextJson, openrouter.id, d1.nextActiveId);
    expect(d2.nextActiveId).toBe('');
    expect(ensureProviderPresets(d2.nextJson)).toEqual([]);
    expect(resolveActiveProviderPreset(d2.nextJson, '')).toBeNull();
  });
});
