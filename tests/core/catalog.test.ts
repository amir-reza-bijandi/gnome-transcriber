import { describe, expect, it } from 'vitest';
import {
  MODEL_CATALOG,
  SILERO_VAD_META,
  TINYASR_COMMIT,
  TINYLID_META,
  getLanguagePackById,
  resolvePackForLanguage,
} from '../../src/core/catalog.js';

const EXPECTED_PACK_IDS = [
  'en-fa',
  'en-ru-uk',
  'en-es-it-pt',
  'en-km',
  'fr-de',
  'ar',
  'hi-mr-ur',
  'id-ms',
  'pl-cs-sk',
  'tr-az',
  'uz',
  'zh',
] as const;

describe('MODEL_CATALOG', () => {
  it('contains all 12 official tinyasr language packs pinned to the verified commit', () => {
    expect(MODEL_CATALOG).toHaveLength(13);

    const ids = MODEL_CATALOG.map((pack) => pack.id);
    for (const expectedId of EXPECTED_PACK_IDS) {
      expect(ids).toContain(expectedId);
    }

    const expectedPrefix = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_COMMIT}/models/`;
    expect(TINYASR_COMMIT).toBe('074a32767c4e9a1088355399156372b38ee09354');

    for (const id of EXPECTED_PACK_IDS) {
      const pack = getLanguagePackById(id)!;
      expect(pack.filename).toBe(`${pack.id}.tzf`);
      expect(pack.archiveFilename).toBe(`${pack.id}.tzf.gz`);
      expect(pack.url).toBe(`${expectedPrefix}${pack.id}.tzf.gz`);
      expect(pack.languages.length).toBeGreaterThan(0);
      expect(pack.approxSizeBytes).toBeGreaterThan(0);
    }
  });

  it('includes en-fa with English and Persian (Farsi) languages', () => {
    const enFa = getLanguagePackById('en-fa');
    expect(enFa).toBeDefined();
    expect(enFa?.languages).toEqual(['en', 'fa']);
  });

  it('pins silero_vad.onnx.gz and tinylid.bin.gz to the verified commit', () => {
    const expectedPrefix = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_COMMIT}/models/`;

    expect(SILERO_VAD_META.filename).toBe('silero_vad.onnx');
    expect(SILERO_VAD_META.archiveFilename).toBe('silero_vad.onnx.gz');
    expect(SILERO_VAD_META.url).toBe(`${expectedPrefix}silero_vad.onnx.gz`);

    expect(TINYLID_META.filename).toBe('tinylid.bin');
    expect(TINYLID_META.archiveFilename).toBe('tinylid.bin.gz');
    expect(TINYLID_META.url).toBe(`${expectedPrefix}tinylid.bin.gz`);
  });
});

describe('resolvePackForLanguage', () => {
  it('selects en-fa when Persian is detected and both en-fa and en-ru-uk are installed', () => {
    expect(resolvePackForLanguage('fa', ['en-fa', 'en-ru-uk'], 'en-fa')).toBe('en-fa');
  });

  it('honors the selected Persian pack while retaining English routing priority', () => {
    const shenava = 'shenava-rizeh-v1.6';
    const installed = ['en-fa', shenava];
    expect(resolvePackForLanguage('fa', installed, shenava)).toBe(shenava);
    expect(resolvePackForLanguage('fa', installed, 'en-fa')).toBe('en-fa');
    expect(resolvePackForLanguage('en', installed, shenava)).toBe('en-fa');
  });

  it('prefers en-ru-uk over en-fa when English is detected and both are installed', () => {
    expect(resolvePackForLanguage('en', ['en-fa', 'en-ru-uk'], 'en-fa')).toBe('en-ru-uk');
  });

  it('matches language codes case-insensitively', () => {
    expect(resolvePackForLanguage('FA', ['en-fa', 'en-ru-uk'], 'en-ru-uk')).toBe('en-fa');
  });

  it('falls back to fallbackId when detected language is not covered by any installed pack', () => {
    expect(resolvePackForLanguage('ja', ['en-fa', 'en-ru-uk'], 'en-fa')).toBe('en-fa');
  });

  it('falls back to fallbackId when detected language is empty', () => {
    expect(resolvePackForLanguage('', ['en-fa', 'en-ru-uk'], 'en-fa')).toBe('en-fa');
  });
});
