/**
 * Pure TypeScript sound cue preset catalog and resolver (zero GJS imports).
 * Supports None, curated freedesktop theme sounds, GNOME system alert files,
 * and user-selected custom audio file paths.
 */

export interface SoundCuePreset {
  readonly id: string;
  readonly label: string;
  readonly kind: 'none' | 'theme' | 'file';
  readonly source?: string;
}

export type ResolvedSoundCue =
  { kind: 'none' } | { kind: 'theme'; themeId: string } | { kind: 'file'; path: string };

export const CUSTOM_SOUND_OPTION_ID = '__custom__';
export const SUPPORTED_CUSTOM_SOUND_EXTENSIONS: readonly string[] = ['.ogg', '.oga', '.wav'];

export function isSupportedCustomSoundFile(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return SUPPORTED_CUSTOM_SOUND_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export const SOUND_CUE_PRESETS: readonly SoundCuePreset[] = [
  { id: '', label: 'None', kind: 'none' },
  {
    id: 'message-new-instant',
    label: 'Pop (Instant Message)',
    kind: 'theme',
    source: 'message-new-instant',
  },
  {
    id: 'audio-volume-change',
    label: 'Soft Click (Volume)',
    kind: 'theme',
    source: 'audio-volume-change',
  },
  { id: 'complete', label: 'Complete Chime', kind: 'theme', source: 'complete' },
  { id: 'message', label: 'Message Tone', kind: 'theme', source: 'message' },
  {
    id: 'dialog-information',
    label: 'Info Tone',
    kind: 'theme',
    source: 'dialog-information',
  },
  { id: 'bell', label: 'System Bell', kind: 'theme', source: 'bell' },
  {
    id: 'gnome-click',
    label: 'GNOME Click',
    kind: 'file',
    source: '/usr/share/sounds/gnome/default/alerts/click.ogg',
  },
  {
    id: 'gnome-hum',
    label: 'GNOME Hum',
    kind: 'file',
    source: '/usr/share/sounds/gnome/default/alerts/hum.ogg',
  },
  {
    id: 'gnome-string',
    label: 'GNOME String',
    kind: 'file',
    source: '/usr/share/sounds/gnome/default/alerts/string.ogg',
  },
  {
    id: 'gnome-swing',
    label: 'GNOME Swing',
    kind: 'file',
    source: '/usr/share/sounds/gnome/default/alerts/swing.ogg',
  },
];

const PRESET_BY_ID = new Map<string, SoundCuePreset>(
  SOUND_CUE_PRESETS.map((preset) => [preset.id, preset]),
);

function normalizeCustomFilePath(trimmed: string): string | null {
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  if (trimmed.startsWith('file://')) {
    const rawPath = trimmed.slice('file://'.length);
    try {
      const decoded = decodeURIComponent(rawPath);
      return decoded.startsWith('/') ? decoded : null;
    } catch {
      return rawPath.startsWith('/') ? rawPath : null;
    }
  }
  return null;
}

export function isCustomSoundPath(settingValue: string): boolean {
  return normalizeCustomFilePath(settingValue.trim()) !== null;
}

export function resolveSoundCue(settingValue: string): ResolvedSoundCue {
  const trimmed = settingValue.trim();
  if (trimmed.length === 0) {
    return { kind: 'none' };
  }

  const preset = PRESET_BY_ID.get(trimmed);
  if (preset) {
    if (preset.kind === 'none') {
      return { kind: 'none' };
    }
    if (preset.kind === 'file' && preset.source) {
      return { kind: 'file', path: preset.source };
    }
    return { kind: 'theme', themeId: preset.source ?? preset.id };
  }

  const customPath = normalizeCustomFilePath(trimmed);
  if (customPath !== null) {
    return { kind: 'file', path: customPath };
  }

  return { kind: 'theme', themeId: trimmed };
}

export function getSoundCueDisplayLabel(settingValue: string): string {
  const trimmed = settingValue.trim();
  if (trimmed.length === 0) {
    return 'None';
  }

  const preset = PRESET_BY_ID.get(trimmed);
  if (preset) {
    return preset.label;
  }

  const customPath = normalizeCustomFilePath(trimmed);
  if (customPath !== null) {
    const parts = customPath.split('/').filter((segment) => segment.length > 0);
    return parts[parts.length - 1] ?? customPath;
  }

  return trimmed;
}
