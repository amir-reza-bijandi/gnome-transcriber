import type { LanguagePackMeta, ModelFileMeta } from './types.js';

export const TINYASR_COMMIT = '074a32767c4e9a1088355399156372b38ee09354';

export const TINYASR_MODELS_BASE_URL = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_COMMIT}/models`;

const MiB = 1024 * 1024;

function modelUrl(archiveFilename: string): string {
  return `${TINYASR_MODELS_BASE_URL}/${archiveFilename}`;
}

export const SILERO_VAD_META: ModelFileMeta = {
  id: 'silero_vad',
  filename: 'silero_vad.onnx',
  archiveFilename: 'silero_vad.onnx.gz',
  url: modelUrl('silero_vad.onnx.gz'),
  approxSizeBytes: Math.round(1.8 * MiB),
};

export const TINYLID_META: ModelFileMeta = {
  id: 'tinylid',
  filename: 'tinylid.bin',
  archiveFilename: 'tinylid.bin.gz',
  url: modelUrl('tinylid.bin.gz'),
  approxSizeBytes: Math.round(3.9 * MiB),
};

/**
 * Official `dkaraush/tinyasr` language packs pinned to `TINYASR_COMMIT`.
 *
 * `priority` matches the deterministic language preference order in `helper/src/engine.rs`
 * (lower value = higher preference when multiple installed packs support a detected language,
 * e.g. `en-ru-uk` is preferred over `en-fa` for English due to lower English WER).
 */
export const MODEL_CATALOG: readonly LanguagePackMeta[] = [
  {
    id: 'en-fa',
    name: 'English + Persian (Farsi)',
    languages: ['en', 'fa'],
    filename: 'en-fa.tzf',
    archiveFilename: 'en-fa.tzf.gz',
    url: modelUrl('en-fa.tzf.gz'),
    approxSizeBytes: Math.round(28.7 * MiB),
    priority: 3,
  },
  {
    id: 'shenava-rizeh-v1.6',
    name: 'English + Persian (Shenava Rizeh v1.6)',
    languages: ['en', 'fa'],
    filename: 'shenava-rizeh-v1.6.tzf',
    archiveFilename: 'shenava-rizeh-v1.6.tzf',
    url: 'https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.6/resolve/ba40e475ebb59484ef5ffbfdd7cb030848525e34/shenava-rizeh-v1.6.tzf',
    approxSizeBytes: 34_619_127,
    sha256: 'df181fd7664592c013d0b8346f41331be16c50ddc7ddea8c38bbc3abe9965fc1',
    priority: 13,
  },
  {
    id: 'en-ru-uk',
    name: 'English + Russian + Ukrainian',
    languages: ['en', 'ru', 'uk'],
    filename: 'en-ru-uk.tzf',
    archiveFilename: 'en-ru-uk.tzf.gz',
    url: modelUrl('en-ru-uk.tzf.gz'),
    approxSizeBytes: Math.round(32.5 * MiB),
    priority: 1,
  },
  {
    id: 'en-es-it-pt',
    name: 'English + Spanish + Italian + Portuguese',
    languages: ['en', 'es', 'it', 'pt'],
    filename: 'en-es-it-pt.tzf',
    archiveFilename: 'en-es-it-pt.tzf.gz',
    url: modelUrl('en-es-it-pt.tzf.gz'),
    approxSizeBytes: Math.round(33.5 * MiB),
    priority: 2,
  },
  {
    id: 'en-km',
    name: 'English + Khmer',
    languages: ['en', 'km'],
    filename: 'en-km.tzf',
    archiveFilename: 'en-km.tzf.gz',
    url: modelUrl('en-km.tzf.gz'),
    approxSizeBytes: Math.round(29.5 * MiB),
    priority: 4,
  },
  {
    id: 'fr-de',
    name: 'French + German',
    languages: ['fr', 'de'],
    filename: 'fr-de.tzf',
    archiveFilename: 'fr-de.tzf.gz',
    url: modelUrl('fr-de.tzf.gz'),
    approxSizeBytes: Math.round(31.0 * MiB),
    priority: 5,
  },
  {
    id: 'ar',
    name: 'Arabic',
    languages: ['ar'],
    filename: 'ar.tzf',
    archiveFilename: 'ar.tzf.gz',
    url: modelUrl('ar.tzf.gz'),
    approxSizeBytes: Math.round(29.0 * MiB),
    priority: 6,
  },
  {
    id: 'hi-mr-ur',
    name: 'Hindi + Marathi + Urdu',
    languages: ['hi', 'mr', 'ur'],
    filename: 'hi-mr-ur.tzf',
    archiveFilename: 'hi-mr-ur.tzf.gz',
    url: modelUrl('hi-mr-ur.tzf.gz'),
    approxSizeBytes: Math.round(32.0 * MiB),
    priority: 7,
  },
  {
    id: 'id-ms',
    name: 'Indonesian + Malay',
    languages: ['id', 'ms'],
    filename: 'id-ms.tzf',
    archiveFilename: 'id-ms.tzf.gz',
    url: modelUrl('id-ms.tzf.gz'),
    approxSizeBytes: Math.round(29.5 * MiB),
    priority: 8,
  },
  {
    id: 'pl-cs-sk',
    name: 'Polish + Czech + Slovak',
    languages: ['pl', 'cs', 'sk'],
    filename: 'pl-cs-sk.tzf',
    archiveFilename: 'pl-cs-sk.tzf.gz',
    url: modelUrl('pl-cs-sk.tzf.gz'),
    approxSizeBytes: Math.round(32.0 * MiB),
    priority: 9,
  },
  {
    id: 'tr-az',
    name: 'Turkish + Azerbaijani',
    languages: ['tr', 'az'],
    filename: 'tr-az.tzf',
    archiveFilename: 'tr-az.tzf.gz',
    url: modelUrl('tr-az.tzf.gz'),
    approxSizeBytes: Math.round(30.0 * MiB),
    priority: 10,
  },
  {
    id: 'uz',
    name: 'Uzbek',
    languages: ['uz'],
    filename: 'uz.tzf',
    archiveFilename: 'uz.tzf.gz',
    url: modelUrl('uz.tzf.gz'),
    approxSizeBytes: Math.round(28.5 * MiB),
    priority: 11,
  },
  {
    id: 'zh',
    name: 'Chinese',
    languages: ['zh'],
    filename: 'zh.tzf',
    archiveFilename: 'zh.tzf.gz',
    url: modelUrl('zh.tzf.gz'),
    approxSizeBytes: Math.round(34.0 * MiB),
    priority: 12,
  },
];

const PACKS_BY_ID = new Map<string, LanguagePackMeta>(MODEL_CATALOG.map((pack) => [pack.id, pack]));

const PACKS_BY_PRIORITY: readonly LanguagePackMeta[] = [...MODEL_CATALOG].sort(
  (a, b) => a.priority - b.priority,
);

export function getLanguagePackById(packId: string): LanguagePackMeta | undefined {
  return PACKS_BY_ID.get(packId);
}

/**
 * Selects the best installed language pack for a detected ISO 639-1 language code.
 * Mirrors the deterministic preference order in `helper/src/engine.rs::select_pack`.
 */
export function resolvePackForLanguage(
  detectedLang: string,
  installedIds: readonly string[],
  fallbackId: string,
): string {
  const normalizedLang = detectedLang.trim().toLowerCase();
  if (!normalizedLang) {
    return fallbackId;
  }

  const installedSet = new Set(installedIds);

  if (
    normalizedLang === 'fa' &&
    installedSet.has(fallbackId) &&
    getLanguagePackById(fallbackId)?.languages.includes('fa')
  ) {
    return fallbackId;
  }

  for (const pack of PACKS_BY_PRIORITY) {
    if (
      installedSet.has(pack.id) &&
      pack.languages.some((code) => code.toLowerCase() === normalizedLang)
    ) {
      return pack.id;
    }
  }

  // Fallback for any custom/non-catalog pack whose dash-delimited ID contains the language code.
  for (const packId of installedIds) {
    if (packId.split('-').some((part) => part.toLowerCase() === normalizedLang)) {
      return packId;
    }
  }

  return fallbackId;
}
