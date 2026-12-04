import { describe, expect, it } from 'vitest';
import {
  deleteFallbackApiKey,
  presetSecretKey,
  readFallbackApiKey,
  writeFallbackApiKey,
} from '../../src/postprocess/secretFallback.js';

describe('secretFallback', () => {
  it('formats preset secret keys with preset: prefix', () => {
    expect(presetSecretKey('default')).toBe('preset:default');
    expect(presetSecretKey('openrouter')).toBe('preset:openrouter');
  });

  it('returns legacy plain-string fallback only for the migrated default preset', () => {
    expect(readFallbackApiKey('sk-legacy', 'default')).toBe('sk-legacy');
    expect(readFallbackApiKey('sk-legacy', 'ollama')).toBe('');
    expect(readFallbackApiKey('sk-legacy', 'openrouter')).toBe('');
  });

  it('clears legacy plain-string fallback when default preset key is cleared', () => {
    const next = writeFallbackApiKey('sk-legacy', 'default', '');
    expect(readFallbackApiKey(next, 'default')).toBe('');
  });

  it('stores isolated keys per preset in a JSON map and deletes only the target preset', () => {
    const step1 = writeFallbackApiKey('sk-legacy', 'openrouter', 'sk-or-1');
    expect(readFallbackApiKey(step1, 'default')).toBe('sk-legacy');
    expect(readFallbackApiKey(step1, 'openrouter')).toBe('sk-or-1');

    const step2 = writeFallbackApiKey(step1, 'default', 'sk-new-default');
    expect(readFallbackApiKey(step2, 'default')).toBe('sk-new-default');
    expect(readFallbackApiKey(step2, 'openrouter')).toBe('sk-or-1');

    const step3 = deleteFallbackApiKey(step2, 'openrouter');
    expect(readFallbackApiKey(step3, 'openrouter')).toBe('');
    expect(readFallbackApiKey(step3, 'default')).toBe('sk-new-default');
  });
});
