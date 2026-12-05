export const DEFAULT_TRANSLATION_LANGUAGE = 'English';

export const TRANSLATION_LANGUAGES: readonly string[] = [
  'English',
  'Arabic',
  'Azerbaijani',
  'Chinese (Simplified)',
  'Chinese (Traditional)',
  'Czech',
  'Danish',
  'Dutch',
  'Finnish',
  'French',
  'German',
  'Greek',
  'Hebrew',
  'Hindi',
  'Hungarian',
  'Indonesian',
  'Italian',
  'Japanese',
  'Khmer',
  'Korean',
  'Malay',
  'Marathi',
  'Norwegian',
  'Persian (Farsi)',
  'Polish',
  'Portuguese',
  'Romanian',
  'Russian',
  'Slovak',
  'Spanish',
  'Swedish',
  'Thai',
  'Turkish',
  'Ukrainian',
  'Urdu',
  'Uzbek',
  'Vietnamese',
];

export const QUICK_TRANSLATION_LANGUAGES: readonly string[] = [
  'English',
  'Persian (Farsi)',
  'Spanish',
  'French',
  'German',
  'Arabic',
  'Russian',
  'Chinese (Simplified)',
  'Japanese',
  'Korean',
  'Turkish',
  'Italian',
  'Portuguese',
  'Hindi',
];

const PRESET_LANGUAGE_SET = new Set<string>(TRANSLATION_LANGUAGES);

export function resolveTranslationLanguage(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_TRANSLATION_LANGUAGE;
}

export function isPresetTranslationLanguage(language: string): boolean {
  return PRESET_LANGUAGE_SET.has(language.trim());
}
