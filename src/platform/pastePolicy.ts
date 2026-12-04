export type PasteShortcut = 'ctrl-v' | 'ctrl-shift-v';

export const DEFAULT_TERMINAL_CLASSES: readonly string[] = [
  'org.gnome.Console',
  'org.gnome.Terminal',
  'gnome-terminal',
  'kgx',
  'com.mitchellh.ghostty',
  'Alacritty',
  'kitty',
  'foot',
  'wezterm',
  'org.wezfurlong.wezterm',
  'Tilix',
  'terminator',
  'konsole',
  'Ptyxis',
  'org.gnome.Ptyxis',
];

function lastDotSegment(value: string): string {
  const idx = value.lastIndexOf('.');
  return idx >= 0 ? value.slice(idx + 1) : value;
}

function matchesTerminalEntry(wmClass: string, entry: string): boolean {
  if (wmClass === entry) {
    return true;
  }

  if (wmClass.startsWith(`${entry}-`) || wmClass.startsWith(`${entry}.`)) {
    return true;
  }

  if (wmClass.includes('.') && lastDotSegment(wmClass) === entry) {
    return true;
  }

  if (entry.includes('.') && lastDotSegment(entry) === wmClass) {
    return true;
  }

  return false;
}

/**
 * Determines whether direct paste should synthesize Ctrl+Shift+V (terminals) or Ctrl+V.
 */
export function resolvePasteShortcut(
  wmClass: string | null | undefined,
  terminalClasses: readonly string[],
): PasteShortcut {
  if (!wmClass) {
    return 'ctrl-v';
  }

  const normalizedClass = wmClass.trim().toLowerCase();
  if (normalizedClass.length === 0) {
    return 'ctrl-v';
  }

  for (const rawEntry of terminalClasses) {
    const entry = rawEntry.trim().toLowerCase();
    if (entry.length === 0) {
      continue;
    }
    if (matchesTerminalEntry(normalizedClass, entry)) {
      return 'ctrl-shift-v';
    }
  }

  return 'ctrl-v';
}
