import { DEFAULT_PROMPT_PRESETS, type PromptPreset } from './types.js';

export function parseCustomPresets(rawJson: string): PromptPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: PromptPreset[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.id === 'string' &&
        rec.id.trim().length > 0 &&
        typeof rec.name === 'string' &&
        rec.name.trim().length > 0 &&
        typeof rec.prompt === 'string'
      ) {
        result.push({
          id: rec.id,
          name: rec.name,
          prompt: rec.prompt,
          builtIn: rec.builtIn === true,
        });
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function mergePromptPresets(rawJson: string): PromptPreset[] {
  const custom = parseCustomPresets(rawJson);
  const customById = new Map<string, PromptPreset>(custom.map((preset) => [preset.id, preset]));

  const merged: PromptPreset[] = DEFAULT_PROMPT_PRESETS.map((builtIn) => {
    const override = customById.get(builtIn.id);
    if (override) {
      customById.delete(builtIn.id);
      return {
        ...builtIn,
        prompt: override.prompt,
        builtIn: true,
      };
    }
    return { ...builtIn };
  });

  for (const extra of customById.values()) {
    merged.push({ ...extra, builtIn: false });
  }

  return merged;
}

export function resolveActiveSystemPrompt(rawJson: string, activeId: string): string {
  const merged = mergePromptPresets(rawJson);
  const match = merged.find((preset) => preset.id === activeId) ?? merged[0];
  return match?.prompt ?? DEFAULT_PROMPT_PRESETS[0]!.prompt;
}

function slugifyPresetName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'custom-preset';
}

export function addCustomPreset(
  rawJson: string,
  name: string,
  prompt = '',
): { nextJson: string; created: PromptPreset } {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }

  const existing = parseCustomPresets(rawJson);
  const allIds = new Set(mergePromptPresets(rawJson).map((p) => p.id));
  const baseId = `custom-${slugifyPresetName(trimmedName)}`;
  let id = baseId;
  let suffix = 2;
  while (allIds.has(id)) {
    id = `${baseId}-${suffix++}`;
  }

  const created: PromptPreset = {
    id,
    name: trimmedName,
    prompt,
    builtIn: false,
  };

  existing.push(created);
  return {
    nextJson: JSON.stringify(existing),
    created,
  };
}

export function renameCustomPreset(rawJson: string, presetId: string, newName: string): string {
  const trimmedName = newName.trim();
  if (trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }
  if (DEFAULT_PROMPT_PRESETS.some((p) => p.id === presetId)) {
    throw new Error('Built-in presets cannot be renamed');
  }

  const existing = parseCustomPresets(rawJson);
  const updated = existing.map((preset) =>
    preset.id === presetId ? { ...preset, name: trimmedName } : preset,
  );
  return JSON.stringify(updated);
}

export function deleteCustomPreset(
  rawJson: string,
  presetId: string,
  activeId: string,
): { nextJson: string; nextActiveId: string } {
  if (DEFAULT_PROMPT_PRESETS.some((p) => p.id === presetId)) {
    throw new Error('Built-in presets cannot be deleted');
  }

  const existing = parseCustomPresets(rawJson);
  const filtered = existing.filter((preset) => preset.id !== presetId);
  const nextJson = JSON.stringify(filtered);
  const merged = mergePromptPresets(nextJson);
  const nextActiveId =
    activeId === presetId || !merged.some((p) => p.id === activeId)
      ? (merged[0]?.id ?? DEFAULT_PROMPT_PRESETS[0]!.id)
      : activeId;

  return { nextJson, nextActiveId };
}

export function updatePresetPrompt(rawJson: string, presetId: string, promptText: string): string {
  const existing = parseCustomPresets(rawJson);
  const builtIn = DEFAULT_PROMPT_PRESETS.find((p) => p.id === presetId);
  const filtered = existing.filter((p) => p.id !== presetId);

  if (builtIn) {
    if (promptText !== builtIn.prompt) {
      filtered.push({
        id: builtIn.id,
        name: builtIn.name,
        prompt: promptText,
        builtIn: true,
      });
    }
  } else {
    const current = existing.find((p) => p.id === presetId);
    filtered.push({
      id: presetId,
      name: current?.name ?? presetId,
      prompt: promptText,
      builtIn: false,
    });
  }

  return JSON.stringify(filtered);
}

export function cyclePromptPreset(rawJson: string, activeId: string): PromptPreset {
  const presets = mergePromptPresets(rawJson);
  const currentIdx = presets.findIndex((p) => p.id === activeId);
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % presets.length : 0;
  return presets[nextIdx] ?? DEFAULT_PROMPT_PRESETS[0]!;
}
