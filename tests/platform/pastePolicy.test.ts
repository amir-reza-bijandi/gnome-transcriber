import { describe, expect, it } from 'vitest';
import { DEFAULT_TERMINAL_CLASSES, resolvePasteShortcut } from '../../src/platform/pastePolicy.js';

describe('resolvePasteShortcut', () => {
  const terminalList = [
    'gnome-terminal',
    'kgx',
    'kitty',
    'alacritty',
    'ghostty',
    'wezterm',
    'foot',
  ];

  it.each([
    'gnome-terminal',
    'GNOME-TERMINAL',
    'gnome-terminal-server',
    'kgx',
    'KGX',
    'kitty',
    'Kitty',
    'alacritty',
    'Alacritty',
    'ghostty',
    'com.mitchellh.ghostty',
    'wezterm',
    'org.wezfurlong.wezterm',
    'foot',
    'FOOT',
  ])('returns ctrl-shift-v for terminal WM_CLASS "%s"', (wmClass) => {
    expect(resolvePasteShortcut(wmClass, terminalList)).toBe('ctrl-shift-v');
  });

  it.each([
    'firefox',
    'org.mozilla.firefox',
    'code',
    'org.gnome.TextEditor',
    'chromium',
    'slack',
    'obsidian',
    'nautilus',
    'org.gnome.Nautilus',
  ])('returns ctrl-v for non-terminal WM_CLASS "%s"', (wmClass) => {
    expect(resolvePasteShortcut(wmClass, terminalList)).toBe('ctrl-v');
  });

  it('matches short WM_CLASS against reverse-DNS entries in DEFAULT_TERMINAL_CLASSES', () => {
    expect(resolvePasteShortcut('org.gnome.Console', DEFAULT_TERMINAL_CLASSES)).toBe(
      'ctrl-shift-v',
    );
    expect(resolvePasteShortcut('org.gnome.Terminal', DEFAULT_TERMINAL_CLASSES)).toBe(
      'ctrl-shift-v',
    );
    expect(resolvePasteShortcut('ghostty', DEFAULT_TERMINAL_CLASSES)).toBe('ctrl-shift-v');
    expect(resolvePasteShortcut('ptyxis', DEFAULT_TERMINAL_CLASSES)).toBe('ctrl-shift-v');
    expect(resolvePasteShortcut('org.gnome.Ptyxis', DEFAULT_TERMINAL_CLASSES)).toBe('ctrl-shift-v');
  });

  it('returns ctrl-v for null, undefined, empty WM_CLASS, or empty terminal list', () => {
    expect(resolvePasteShortcut(null, terminalList)).toBe('ctrl-v');
    expect(resolvePasteShortcut(undefined, terminalList)).toBe('ctrl-v');
    expect(resolvePasteShortcut('', terminalList)).toBe('ctrl-v');
    expect(resolvePasteShortcut('   ', terminalList)).toBe('ctrl-v');
    expect(resolvePasteShortcut('kitty', [])).toBe('ctrl-v');
    expect(resolvePasteShortcut('kitty', ['', '   '])).toBe('ctrl-v');
  });
});
