import { DEFAULT_PROMPT_PRESETS, type PromptPreset } from './types.js';

interface PromptPresetsV2Envelope {
  version: 2;
  presets: PromptPreset[];
}

function sanitizePresetArray(items: readonly unknown[]): PromptPreset[] {
  const result: PromptPreset[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id === 'string' &&
      rec.id.trim().length > 0 &&
      !seen.has(rec.id) &&
      typeof rec.name === 'string' &&
      rec.name.trim().length > 0 &&
      typeof rec.prompt === 'string'
    ) {
      seen.add(rec.id);
      result.push({
        id: rec.id,
        name: rec.name.trim(),
        prompt: rec.prompt,
        builtIn: rec.builtIn === true,
      });
    }
  }
  return result;
}

function serializePresetsV2(presets: PromptPreset[]): string {
  const envelope: PromptPresetsV2Envelope = {
    version: 2,
    presets,
  };
  return JSON.stringify(envelope);
}

export function parseCustomPresets(rawJson: string): PromptPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return sanitizePresetArray(parsed);
    }
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).version === 2 &&
      Array.isArray((parsed as Record<string, unknown>).presets)
    ) {
      return sanitizePresetArray((parsed as { presets: unknown[] }).presets);
    }
    return [];
  } catch {
    return [];
  }
}

export function mergePromptPresets(rawJson: string): PromptPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).version === 2 &&
      Array.isArray((parsed as Record<string, unknown>).presets)
    ) {
      return sanitizePresetArray((parsed as { presets: unknown[] }).presets);
    }

    if (Array.isArray(parsed) && parsed.length > 0) {
      const custom = sanitizePresetArray(parsed);
      const customById = new Map<string, PromptPreset>(custom.map((preset) => [preset.id, preset]));

      const merged: PromptPreset[] = DEFAULT_PROMPT_PRESETS.map((builtIn) => {
        const override = customById.get(builtIn.id);
        if (override) {
          customById.delete(builtIn.id);
          return {
            ...builtIn,
            name: override.name,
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
  } catch {
    // Fall through to starter defaults.
  }

  return DEFAULT_PROMPT_PRESETS.map((preset) => ({ ...preset }));
}

export function resolveActivePromptPreset(rawJson: string, activeId: string): PromptPreset | null {
  const presets = mergePromptPresets(rawJson);
  if (presets.length === 0) {
    return null;
  }
  return presets.find((preset) => preset.id === activeId) ?? presets[0] ?? null;
}

export function resolveActiveSystemPrompt(rawJson: string, activeId: string): string | null {
  const active = resolveActivePromptPreset(rawJson, activeId);
  return active ? active.prompt : null;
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

  const existing = mergePromptPresets(rawJson);
  const allIds = new Set(existing.map((p) => p.id));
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
    nextJson: serializePresetsV2(existing),
    created,
  };
}

export function updatePromptPreset(
  rawJson: string,
  presetId: string,
  patch: { name?: string; prompt?: string },
): string {
  const existing = mergePromptPresets(rawJson);
  const trimmedName = patch.name !== undefined ? patch.name.trim() : undefined;
  if (trimmedName !== undefined && trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }

  const updated = existing.map((preset) =>
    preset.id === presetId
      ? {
          ...preset,
          ...(trimmedName !== undefined ? { name: trimmedName } : {}),
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        }
      : preset,
  );
  return serializePresetsV2(updated);
}

export function renameCustomPreset(rawJson: string, presetId: string, newName: string): string {
  return updatePromptPreset(rawJson, presetId, { name: newName });
}

export function deleteCustomPreset(
  rawJson: string,
  presetId: string,
  activeId: string,
): { nextJson: string; nextActiveId: string } {
  const existing = mergePromptPresets(rawJson);
  const filtered = existing.filter((preset) => preset.id !== presetId);
  const nextJson = serializePresetsV2(filtered);
  if (filtered.length === 0) {
    return { nextJson, nextActiveId: '' };
  }
  const nextActiveId =
    activeId === presetId || !filtered.some((p) => p.id === activeId) ? filtered[0]!.id : activeId;

  return { nextJson, nextActiveId };
}

export function updatePresetPrompt(rawJson: string, presetId: string, promptText: string): string {
  return updatePromptPreset(rawJson, presetId, { prompt: promptText });
}

export function movePromptPreset(
  rawJson: string,
  presetId: string,
  direction: 'up' | 'down',
): string {
  const existing = mergePromptPresets(rawJson);
  const index = existing.findIndex((preset) => preset.id === presetId);
  if (index < 0) {
    return rawJson;
  }
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= existing.length) {
    return rawJson;
  }
  const next = [...existing];
  const [item] = next.splice(index, 1);
  next.splice(targetIndex, 0, item!);
  return serializePresetsV2(next);
}

export function cyclePromptPreset(rawJson: string, activeId: string): PromptPreset | null {
  const presets = mergePromptPresets(rawJson);
  if (presets.length === 0) {
    return null;
  }
  const currentIdx = presets.findIndex((p) => p.id === activeId);
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % presets.length : 0;
  return presets[nextIdx] ?? presets[0] ?? null;
}
