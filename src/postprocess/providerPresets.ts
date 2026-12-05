import {
  DEFAULT_BASE_URLS,
  type PostProcessProvider,
  type ProviderPreset,
  type ThinkingLevel,
} from './types.js';

export type LegacyProviderSettings = Omit<ProviderPreset, 'id' | 'name'>;

interface ProviderPresetsV2Envelope {
  version: 2;
  presets: ProviderPreset[];
}

function isValidProvider(value: unknown): value is PostProcessProvider {
  return value === 'openai' || value === 'gemini' || value === 'anthropic';
}

function isValidThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    value === 'off' ||
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high'
  );
}

function slugifyPresetName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'provider';
}

function sanitizeProviderArray(items: readonly unknown[]): ProviderPreset[] {
  const result: ProviderPreset[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== 'string' ||
      rec.id.trim().length === 0 ||
      seen.has(rec.id) ||
      typeof rec.name !== 'string' ||
      rec.name.trim().length === 0
    ) {
      continue;
    }
    const provider: PostProcessProvider = isValidProvider(rec.provider) ? rec.provider : 'openai';
    const baseUrl =
      typeof rec.baseUrl === 'string' && rec.baseUrl.trim().length > 0
        ? rec.baseUrl
        : DEFAULT_BASE_URLS[provider];
    const model = typeof rec.model === 'string' ? rec.model : '';
    const thinkingLevel: ThinkingLevel = isValidThinkingLevel(rec.thinkingLevel)
      ? rec.thinkingLevel
      : 'off';

    seen.add(rec.id);
    result.push({
      id: rec.id,
      name: rec.name.trim(),
      provider,
      baseUrl,
      model,
      thinkingLevel,
    });
  }
  return result;
}

function serializeProviderPresetsV2(presets: ProviderPreset[]): string {
  const envelope: ProviderPresetsV2Envelope = {
    version: 2,
    presets,
  };
  return JSON.stringify(envelope);
}

export function parseProviderPresets(rawJson: string): ProviderPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return sanitizeProviderArray(parsed);
    }
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).version === 2 &&
      Array.isArray((parsed as Record<string, unknown>).presets)
    ) {
      return sanitizeProviderArray((parsed as { presets: unknown[] }).presets);
    }
    return [];
  } catch {
    return [];
  }
}

export function ensureProviderPresets(rawJson: string): ProviderPreset[] {
  return parseProviderPresets(rawJson);
}

export function resolveActiveProviderPreset(
  rawJson: string,
  activeId: string,
): ProviderPreset | null {
  const presets = ensureProviderPresets(rawJson);
  if (presets.length === 0) {
    return null;
  }
  return presets.find((p) => p.id === activeId) ?? presets[0] ?? null;
}

export function addProviderPreset(
  rawJson: string,
  name: string,
  template: LegacyProviderSettings,
): { nextJson: string; created: ProviderPreset } {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }

  const existing = ensureProviderPresets(rawJson);
  const usedIds = new Set(existing.map((p) => p.id));
  const baseId = slugifyPresetName(trimmedName);
  let id = baseId;
  let suffix = 2;
  while (usedIds.has(id)) {
    id = `${baseId}-${suffix++}`;
  }

  const provider: PostProcessProvider = isValidProvider(template.provider)
    ? template.provider
    : 'openai';
  const created: ProviderPreset = {
    id,
    name: trimmedName,
    provider,
    baseUrl: template.baseUrl.trim() || DEFAULT_BASE_URLS[provider],
    model: template.model,
    thinkingLevel: isValidThinkingLevel(template.thinkingLevel) ? template.thinkingLevel : 'off',
  };

  existing.push(created);
  return {
    nextJson: serializeProviderPresetsV2(existing),
    created,
  };
}

export function renameProviderPreset(rawJson: string, presetId: string, newName: string): string {
  return updateProviderPreset(rawJson, presetId, { name: newName });
}

export function deleteProviderPreset(
  rawJson: string,
  presetId: string,
  activeId: string,
): { nextJson: string; nextActiveId: string } {
  const existing = ensureProviderPresets(rawJson);
  const filtered = existing.filter((preset) => preset.id !== presetId);
  const nextJson = serializeProviderPresetsV2(filtered);
  if (filtered.length === 0) {
    return { nextJson, nextActiveId: '' };
  }
  const nextActiveId =
    activeId === presetId || !filtered.some((preset) => preset.id === activeId)
      ? filtered[0]!.id
      : activeId;
  return {
    nextJson,
    nextActiveId,
  };
}

export function updateProviderPreset(
  rawJson: string,
  presetId: string,
  patch: Partial<LegacyProviderSettings & { name: string }>,
): string {
  const trimmedName = patch.name !== undefined ? patch.name.trim() : undefined;
  if (trimmedName !== undefined && trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }

  const existing = ensureProviderPresets(rawJson);
  const updated = existing.map((preset) =>
    preset.id === presetId
      ? {
          ...preset,
          ...(trimmedName !== undefined ? { name: trimmedName } : {}),
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
          ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
        }
      : preset,
  );
  return serializeProviderPresetsV2(updated);
}

export function moveProviderPreset(
  rawJson: string,
  presetId: string,
  direction: 'up' | 'down',
): string {
  const existing = ensureProviderPresets(rawJson);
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
  return serializeProviderPresetsV2(next);
}

export function cycleProviderPreset(rawJson: string, activeId: string): ProviderPreset | null {
  const presets = ensureProviderPresets(rawJson);
  if (presets.length === 0) {
    return null;
  }
  const currentIdx = presets.findIndex((preset) => preset.id === activeId);
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % presets.length : 0;
  return presets[nextIdx] ?? presets[0] ?? null;
}
