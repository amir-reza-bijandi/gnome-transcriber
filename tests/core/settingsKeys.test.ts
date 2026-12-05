import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALL_RESETTABLE_SETTINGS_KEYS,
  EXCLUDED_RESET_SETTINGS_KEYS,
  SETTINGS_GROUPS,
  hasModifiedSetting,
} from '../../src/core/settingsKeys.js';

function readSchemaKeys(): string[] {
  const xml = readFileSync(
    join(process.cwd(), 'schemas', 'org.gnome.shell.extensions.transcriber.gschema.xml'),
    'utf8',
  );
  const keys: string[] = [];
  for (const match of xml.matchAll(/<key\s+name="([^"]+)"/g)) {
    const name = match[1];
    if (name) {
      keys.push(name);
    }
  }
  return keys;
}

describe('settingsKeys', () => {
  it('covers every non-credential schema key and excludes API key fallback', () => {
    const schemaKeys = new Set(readSchemaKeys());
    const resettable = new Set(ALL_RESETTABLE_SETTINGS_KEYS);
    const excluded = new Set<string>(EXCLUDED_RESET_SETTINGS_KEYS);

    expect(excluded.has('postprocess-api-key-fallback')).toBe(true);
    expect(resettable.has('postprocess-api-key-fallback')).toBe(false);

    for (const key of ALL_RESETTABLE_SETTINGS_KEYS) {
      expect(schemaKeys.has(key), `resettable key "${key}" missing from schema`).toBe(true);
    }

    for (const key of schemaKeys) {
      if (!excluded.has(key)) {
        expect(resettable.has(key), `schema key "${key}" missing from SETTINGS_GROUPS`).toBe(true);
      }
    }
  });

  it('has no duplicate keys across groups', () => {
    const allGroupKeys = Object.values(SETTINGS_GROUPS).flat();
    expect(new Set(allGroupKeys).size).toBe(allGroupKeys.length);
  });

  it('detects whether any key in a list is modified', () => {
    expect(hasModifiedSetting(['a', 'b'], () => false)).toBe(false);
    expect(hasModifiedSetting(['a', 'b'], (k) => k === 'b')).toBe(true);
    expect(hasModifiedSetting([], () => true)).toBe(false);
  });

  it('keeps user selections out of section reset groups and resets legacy provider keys before presets JSON', () => {
    expect(SETTINGS_GROUPS.languages).toEqual(['language-mode']);
    expect(SETTINGS_GROUPS.postprocessPrompt).toEqual(['postprocess-prompts-json']);
    expect(SETTINGS_GROUPS.postprocessProvider).not.toContain('postprocess-enabled');

    const providerKeys = SETTINGS_GROUPS.postprocessProvider;
    const presetsIdx = providerKeys.indexOf('postprocess-provider-presets-json');
    expect(providerKeys.indexOf('postprocess-provider')).toBeLessThan(presetsIdx);
    expect(providerKeys.indexOf('postprocess-base-url')).toBeLessThan(presetsIdx);
    expect(providerKeys.indexOf('postprocess-model')).toBeLessThan(presetsIdx);
    expect(providerKeys.indexOf('postprocess-thinking-level')).toBeLessThan(presetsIdx);
  });

  it('includes translation settings and toggle-translate-hotkey in resettable groups', () => {
    expect(SETTINGS_GROUPS.shortcuts).toContain('toggle-translate-hotkey');
    expect(SETTINGS_GROUPS.postprocessTranslation).toEqual([
      'postprocess-translate-enabled',
      'postprocess-translate-language',
    ]);
  });

  it('includes audio ducking in audio group and sound cue keys in soundCues group', () => {
    expect(SETTINGS_GROUPS.audio).toEqual([
      'mic-device',
      'max-recording-seconds',
      'audio-ducking-enabled',
      'audio-ducking-volume',
    ]);
    expect(SETTINGS_GROUPS.soundCues).toEqual([
      'sound-cues-enabled',
      'sound-cue-start',
      'sound-cue-stop',
      'sound-cue-complete',
    ]);
  });
});
