import { describe, expect, it } from 'vitest';
import {
  CUSTOM_SOUND_OPTION_ID,
  SOUND_CUE_PRESETS,
  SUPPORTED_CUSTOM_SOUND_EXTENSIONS,
  getSoundCueDisplayLabel,
  isCustomSoundPath,
  isSupportedCustomSoundFile,
  resolveSoundCue,
} from '../../src/core/soundCues.js';

describe('soundCues', () => {
  it('exposes the 11 curated presets and custom option sentinel', () => {
    expect(SOUND_CUE_PRESETS).toHaveLength(11);
    expect(SOUND_CUE_PRESETS[0]).toEqual({ id: '', label: 'None', kind: 'none' });
    expect(CUSTOM_SOUND_OPTION_ID).toBe('__custom__');
  });

  it('resolves empty and whitespace strings to none', () => {
    expect(resolveSoundCue('')).toEqual({ kind: 'none' });
    expect(resolveSoundCue('   ')).toEqual({ kind: 'none' });
    expect(getSoundCueDisplayLabel('')).toBe('None');
    expect(getSoundCueDisplayLabel('   ')).toBe('None');
    expect(isCustomSoundPath('')).toBe(false);
  });

  it('resolves curated freedesktop theme presets', () => {
    expect(resolveSoundCue('message-new-instant')).toEqual({
      kind: 'theme',
      themeId: 'message-new-instant',
    });
    expect(resolveSoundCue('audio-volume-change')).toEqual({
      kind: 'theme',
      themeId: 'audio-volume-change',
    });
    expect(resolveSoundCue('complete')).toEqual({
      kind: 'theme',
      themeId: 'complete',
    });
    expect(getSoundCueDisplayLabel('complete')).toBe('Complete Chime');
    expect(isCustomSoundPath('complete')).toBe(false);
  });

  it('resolves GNOME alert presets to system alert file paths', () => {
    expect(resolveSoundCue('gnome-click')).toEqual({
      kind: 'file',
      path: '/usr/share/sounds/gnome/default/alerts/click.ogg',
    });
    expect(resolveSoundCue('gnome-hum')).toEqual({
      kind: 'file',
      path: '/usr/share/sounds/gnome/default/alerts/hum.ogg',
    });
    expect(resolveSoundCue('gnome-string')).toEqual({
      kind: 'file',
      path: '/usr/share/sounds/gnome/default/alerts/string.ogg',
    });
    expect(resolveSoundCue('gnome-swing')).toEqual({
      kind: 'file',
      path: '/usr/share/sounds/gnome/default/alerts/swing.ogg',
    });
    expect(getSoundCueDisplayLabel('gnome-click')).toBe('GNOME Click');
    expect(isCustomSoundPath('gnome-click')).toBe(false);
  });

  it('resolves custom absolute paths and file:// URIs with basename labels', () => {
    expect(resolveSoundCue('/home/user/My Sounds/chime.wav')).toEqual({
      kind: 'file',
      path: '/home/user/My Sounds/chime.wav',
    });
    expect(resolveSoundCue('file:///home/user/My%20Sounds/chime.wav')).toEqual({
      kind: 'file',
      path: '/home/user/My Sounds/chime.wav',
    });
    expect(isCustomSoundPath('/home/user/My Sounds/chime.wav')).toBe(true);
    expect(isCustomSoundPath('file:///home/user/My%20Sounds/chime.wav')).toBe(true);
    expect(getSoundCueDisplayLabel('/home/user/My Sounds/chime.wav')).toBe('chime.wav');
    expect(getSoundCueDisplayLabel('file:///home/user/My%20Sounds/chime.wav')).toBe('chime.wav');
  });

  it('treats unknown non-path strings as theme IDs', () => {
    expect(resolveSoundCue('custom-theme-sound')).toEqual({
      kind: 'theme',
      themeId: 'custom-theme-sound',
    });
    expect(isCustomSoundPath('custom-theme-sound')).toBe(false);
    expect(getSoundCueDisplayLabel('custom-theme-sound')).toBe('custom-theme-sound');
  });

  it('accepts only libcanberra-compatible OGG/OGA/WAV custom sound files', () => {
    expect(SUPPORTED_CUSTOM_SOUND_EXTENSIONS).toEqual(['.ogg', '.oga', '.wav']);
    expect(isSupportedCustomSoundFile('/home/user/Pop & Click.ogg')).toBe(true);
    expect(isSupportedCustomSoundFile('/home/user/chime.OGA')).toBe(true);
    expect(isSupportedCustomSoundFile('/home/user/ding.wav')).toBe(true);
    expect(isSupportedCustomSoundFile('/home/user/song.mp3')).toBe(false);
    expect(isSupportedCustomSoundFile('/home/user/lossless.flac')).toBe(false);
    expect(isSupportedCustomSoundFile('/home/user/noext')).toBe(false);
  });
});
