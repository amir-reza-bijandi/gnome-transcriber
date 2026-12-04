import {
  DEFAULT_BASE_URLS,
  type PostProcessProvider,
  type ProviderPreset,
  type ThinkingLevel,
} from './types.js';

export type LegacyProviderSettings = Omit<ProviderPreset, 'id' | 'name'>;

const PROVIDER_DEFAULT_NAMES: Readonly<Record<PostProcessProvider, string>> = {
  openai: 'OpenAI',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
};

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

export function parseProviderPresets(rawJson: string): ProviderPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: ProviderPreset[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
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
  } catch {
    return [];
  }
}

export function ensureProviderPresets(
  rawJson: string,
  legacy: LegacyProviderSettings,
): ProviderPreset[] {
  const parsed = parseProviderPresets(rawJson);
  if (parsed.length > 0) {
    return parsed;
  }
  const provider: PostProcessProvider = isValidProvider(legacy.provider)
    ? legacy.provider
    : 'openai';
  return [
    {
      id: 'default',
      name: PROVIDER_DEFAULT_NAMES[provider],
      provider,
      baseUrl: legacy.baseUrl.trim() || DEFAULT_BASE_URLS[provider],
      model: legacy.model,
      thinkingLevel: isValidThinkingLevel(legacy.thinkingLevel) ? legacy.thinkingLevel : 'off',
    },
  ];
}

export function resolveActiveProviderPreset(
  rawJson: string,
  activeId: string,
  legacy: LegacyProviderSettings,
): ProviderPreset {
  const presets = ensureProviderPresets(rawJson, legacy);
  return presets.find((p) => p.id === activeId) ?? presets[0]!;
}

export function addProviderPreset(
  rawJson: string,
  name: string,
  template: LegacyProviderSettings,
  legacy: LegacyProviderSettings,
): { nextJson: string; created: ProviderPreset } {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }

  const existing = ensureProviderPresets(rawJson, legacy);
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
    nextJson: JSON.stringify(existing),
    created,
  };
}

export function renameProviderPreset(
  rawJson: string,
  presetId: string,
  newName: string,
  legacy: LegacyProviderSettings,
): string {
  const trimmedName = newName.trim();
  if (trimmedName.length === 0) {
    throw new Error('Preset name cannot be empty');
  }
  const existing = ensureProviderPresets(rawJson, legacy);
  const updated = existing.map((preset) =>
    preset.id === presetId ? { ...preset, name: trimmedName } : preset,
  );
  return JSON.stringify(updated);
}

export function deleteProviderPreset(
  rawJson: string,
  presetId: string,
  activeId: string,
  legacy: LegacyProviderSettings,
): { nextJson: string; nextActiveId: string } {
  const existing = ensureProviderPresets(rawJson, legacy);
  if (existing.length <= 1) {
    throw new Error('Cannot delete the last remaining provider preset');
  }
  const filtered = existing.filter((preset) => preset.id !== presetId);
  if (filtered.length === 0) {
    throw new Error('Cannot delete the last remaining provider preset');
  }
  const nextActiveId =
    activeId === presetId || !filtered.some((preset) => preset.id === activeId)
      ? filtered[0]!.id
      : activeId;
  return {
    nextJson: JSON.stringify(filtered),
    nextActiveId,
  };
}

export function updateProviderPreset(
  rawJson: string,
  presetId: string,
  patch: Partial<LegacyProviderSettings>,
  legacy: LegacyProviderSettings,
): string {
  const existing = ensureProviderPresets(rawJson, legacy);
  const updated = existing.map((preset) =>
    preset.id === presetId
      ? {
          ...preset,
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
          ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
        }
      : preset,
  );
  return JSON.stringify(updated);
}

export function cycleProviderPreset(
  rawJson: string,
  activeId: string,
  legacy: LegacyProviderSettings,
): ProviderPreset {
  const presets = ensureProviderPresets(rawJson, legacy);
  const currentIdx = presets.findIndex((preset) => preset.id === activeId);
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % presets.length : 0;
  return presets[nextIdx] ?? presets[0]!;
}
