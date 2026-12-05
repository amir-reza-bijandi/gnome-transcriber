import { describe, expect, it } from 'vitest';
import {
  addCustomPreset,
  cyclePromptPreset,
  DEFAULT_PROMPT_PRESETS,
  deleteCustomPreset,
  mergePromptPresets,
  movePromptPreset,
  renameCustomPreset,
  resolveActivePromptPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
  updatePromptPreset,
} from '../../src/postprocess/index.js';

describe('prompt preset helpers', () => {
  it('returns the 3 starter prompts for schema default "[]" and migrates legacy arrays', () => {
    expect(mergePromptPresets('[]').map((p) => p.id)).toEqual(
      DEFAULT_PROMPT_PRESETS.map((p) => p.id),
    );

    const legacyJson = JSON.stringify([
      { id: 'clean-dictation', name: 'Clean Dictation', prompt: 'Custom clean', builtIn: true },
      { id: 'custom-code', name: 'Code Notes', prompt: 'Format as code', builtIn: false },
    ]);
    const merged = mergePromptPresets(legacyJson);
    expect(merged.find((p) => p.id === 'clean-dictation')?.prompt).toBe('Custom clean');
    expect(merged.find((p) => p.id === 'custom-code')?.name).toBe('Code Notes');
    expect(resolveActiveSystemPrompt(legacyJson, 'custom-code')).toBe('Format as code');
  });

  it('allows editing, renaming, and deleting starter prompts down to 0 items', () => {
    const [first, second, third] = DEFAULT_PROMPT_PRESETS;
    const edited = updatePromptPreset('[]', first!.id, {
      name: 'My Clean',
      prompt: 'Updated prompt',
    });
    expect(resolveActivePromptPreset(edited, first!.id)).toMatchObject({
      id: first!.id,
      name: 'My Clean',
      prompt: 'Updated prompt',
    });

    const d1 = deleteCustomPreset(edited, first!.id, first!.id);
    expect(d1.nextActiveId).toBe(second!.id);
    const d2 = deleteCustomPreset(d1.nextJson, second!.id, d1.nextActiveId);
    expect(d2.nextActiveId).toBe(third!.id);
    const d3 = deleteCustomPreset(d2.nextJson, third!.id, d2.nextActiveId);

    expect(d3.nextActiveId).toBe('');
    expect(mergePromptPresets(d3.nextJson)).toEqual([]);
    expect(resolveActivePromptPreset(d3.nextJson, '')).toBeNull();
    expect(resolveActiveSystemPrompt(d3.nextJson, '')).toBeNull();
    expect(cyclePromptPreset(d3.nextJson, '')).toBeNull();
  });

  it('adds, reorders with boundary safety, and cycles presets', () => {
    const { nextJson: json1, created } = addCustomPreset('[]', 'Meeting Summary', 'Summarize it');
    expect(created.id).toBe('custom-meeting-summary');

    const movedUp = movePromptPreset(json1, created.id, 'up');
    const afterUp = mergePromptPresets(movedUp);
    expect(afterUp[afterUp.length - 2]?.id).toBe(created.id);

    // Boundary no-ops
    const firstId = afterUp[0]!.id;
    const lastId = afterUp[afterUp.length - 1]!.id;
    expect(movePromptPreset(movedUp, firstId, 'up')).toBe(movedUp);
    expect(movePromptPreset(movedUp, lastId, 'down')).toBe(movedUp);
    expect(movePromptPreset(movedUp, 'missing-id', 'up')).toBe(movedUp);

    const movedDown = movePromptPreset(movedUp, created.id, 'down');
    expect(mergePromptPresets(movedDown).at(-1)?.id).toBe(created.id);

    const renamed = renameCustomPreset(movedDown, created.id, 'Standup Notes');
    const updated = updatePresetPrompt(renamed, created.id, 'Bullet points only');
    expect(resolveActiveSystemPrompt(updated, created.id)).toBe('Bullet points only');

    let current = firstId;
    const visited: string[] = [];
    const total = mergePromptPresets(updated).length;
    for (let i = 0; i < total; i++) {
      const next = cyclePromptPreset(updated, current);
      expect(next).not.toBeNull();
      visited.push(next!.id);
      current = next!.id;
    }
    expect(visited).toContain(created.id);
    expect(current).toBe(firstId);
  });
});
