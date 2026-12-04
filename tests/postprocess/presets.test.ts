import { describe, expect, it } from 'vitest';
import {
  addCustomPreset,
  cyclePromptPreset,
  DEFAULT_PROMPT_PRESETS,
  deleteCustomPreset,
  mergePromptPresets,
  renameCustomPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
} from '../../src/postprocess/index.js';

describe('prompt preset helpers', () => {
  it('merges built-in presets with custom presets and built-in overrides', () => {
    const customJson = JSON.stringify([
      { id: 'clean-dictation', name: 'Clean Dictation', prompt: 'Custom clean', builtIn: true },
      { id: 'custom-code', name: 'Code Notes', prompt: 'Format as code', builtIn: false },
    ]);

    const merged = mergePromptPresets(customJson);
    expect(merged.find((p) => p.id === 'clean-dictation')?.prompt).toBe('Custom clean');
    expect(merged.find((p) => p.id === 'custom-code')).toEqual({
      id: 'custom-code',
      name: 'Code Notes',
      prompt: 'Format as code',
      builtIn: false,
    });
    expect(resolveActiveSystemPrompt(customJson, 'custom-code')).toBe('Format as code');
  });

  it('adds, renames, updates, cycles, and deletes custom presets', () => {
    const { nextJson: json1, created } = addCustomPreset('[]', 'Meeting Summary', 'Summarize it');
    expect(created.id).toBe('custom-meeting-summary');
    expect(created.builtIn).toBe(false);

    const json2 = renameCustomPreset(json1, created.id, 'Standup Notes');
    const json3 = updatePresetPrompt(json2, created.id, 'Bullet points only');
    expect(resolveActiveSystemPrompt(json3, created.id)).toBe('Bullet points only');

    const firstId = DEFAULT_PROMPT_PRESETS[0]!.id;
    let current = firstId;
    const visited: string[] = [];
    const total = mergePromptPresets(json3).length;
    for (let i = 0; i < total; i++) {
      const next = cyclePromptPreset(json3, current);
      visited.push(next.id);
      current = next.id;
    }
    expect(visited).toContain(created.id);
    expect(current).toBe(firstId);

    const { nextJson: json4, nextActiveId } = deleteCustomPreset(json3, created.id, created.id);
    expect(nextActiveId).toBe(firstId);
    expect(mergePromptPresets(json4).some((p) => p.id === created.id)).toBe(false);
  });

  it('refuses to rename or delete built-in presets', () => {
    const builtInId = DEFAULT_PROMPT_PRESETS[0]!.id;
    expect(() => renameCustomPreset('[]', builtInId, 'Other')).toThrow();
    expect(() => deleteCustomPreset('[]', builtInId, builtInId)).toThrow();
  });
});
