import { describe, expect, it } from 'vitest';
import { filterModels, type ModelOption } from '../../src/postprocess/index.js';

describe('filterModels', () => {
  it('returns all models by default and respects an explicit limit', () => {
    const models: ModelOption[] = Array.from({ length: 120 }, (_, i) => ({
      id: `model-${String(i).padStart(3, '0')}`,
    }));
    const allResult = filterModels(models, '');
    expect(allResult.items).toHaveLength(120);
    expect(allResult.totalMatches).toBe(120);

    const cappedResult = filterModels(models, '', 50);
    expect(cappedResult.items).toHaveLength(50);
    expect(cappedResult.totalMatches).toBe(120);
    expect(cappedResult.items[0]?.id).toBe('model-000');
    expect(cappedResult.items[49]?.id).toBe('model-049');
  });

  it('ranks prefix > substring > fuzzy subsequence matches', () => {
    const models: ModelOption[] = [
      { id: 'x-g-p-t-4-m-ini' },
      { id: 'openrouter/gpt-4o-mini' },
      { id: 'gpt-4o-mini' },
      { id: 'claude-3-5-sonnet' },
    ];
    const result = filterModels(models, 'gpt-4o-mini');
    expect(result.items.map((m) => m.id)).toEqual(['gpt-4o-mini', 'openrouter/gpt-4o-mini']);
    expect(result.totalMatches).toBe(2);
  });

  it('supports case-insensitive subsequence fuzzy matching on id and label', () => {
    const models: ModelOption[] = [
      { id: 'gpt-4o-mini', label: 'GPT 4o Mini' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { id: 'claude-3-7-sonnet', label: 'Claude 3.7 Sonnet' },
    ];
    expect(filterModels(models, 'g4m').items.map((m) => m.id)).toEqual(['gpt-4o-mini']);
    expect(filterModels(models, 'SONNET').items.map((m) => m.id)).toEqual(['claude-3-7-sonnet']);
  });
});
