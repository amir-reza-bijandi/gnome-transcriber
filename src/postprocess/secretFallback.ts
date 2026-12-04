export const DEFAULT_PROVIDER_PRESET_ID = 'default';

export function presetSecretKey(presetId: string): string {
  return `preset:${presetId}`;
}

function parseFallbackMap(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        map[k] = v.trim();
      }
    }
    return map;
  } catch {
    return null;
  }
}

export function readFallbackApiKey(raw: string, presetId: string): string {
  const map = parseFallbackMap(raw);
  if (map !== null) {
    return map[presetSecretKey(presetId)] ?? '';
  }
  // Legacy plain-string fallback applies ONLY to the migrated default preset.
  return presetId === DEFAULT_PROVIDER_PRESET_ID ? raw.trim() : '';
}

export function writeFallbackApiKey(raw: string, presetId: string, apiKey: string): string {
  const trimmedKey = apiKey.trim();
  let map = parseFallbackMap(raw);
  if (map === null) {
    // Migrate legacy plain-string value into the default preset slot before mutating.
    const legacyTrimmed = raw.trim();
    map =
      legacyTrimmed.length > 0
        ? { [presetSecretKey(DEFAULT_PROVIDER_PRESET_ID)]: legacyTrimmed }
        : {};
  }

  const key = presetSecretKey(presetId);
  if (trimmedKey.length === 0) {
    delete map[key];
  } else {
    map[key] = trimmedKey;
  }

  return Object.keys(map).length > 0 ? JSON.stringify(map) : '';
}

export function deleteFallbackApiKey(raw: string, presetId: string): string {
  return writeFallbackApiKey(raw, presetId, '');
}
