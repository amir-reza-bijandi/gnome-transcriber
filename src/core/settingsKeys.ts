/**
 * Canonical GSettings key groupings for per-section and global "Reset to Defaults" actions.
 * Pure TypeScript (no gi://* imports) so unit tests verify 1:1 coverage with the schema XML.
 */
export const SETTINGS_GROUPS = {
  shortcuts: [
    'record-hotkey',
    'cancel-hotkey',
    'toggle-postprocess-hotkey',
    'toggle-translate-hotkey',
    'cycle-preset-hotkey',
    'cycle-provider-preset-hotkey',
    'activation-mode',
  ],
  audio: ['mic-device', 'max-recording-seconds', 'audio-ducking-enabled', 'audio-ducking-volume'],
  soundCues: ['sound-cues-enabled', 'sound-cue-start', 'sound-cue-stop', 'sound-cue-complete'],
  output: ['output-mode', 'preserve-clipboard', 'paste-delay-ms', 'terminal-classes'],
  pill: [
    'pill-position',
    'pill-visualizer-style',
    'pill-visualizer-sensitivity',
    'live-preview-enabled',
    'live-preview-max-lines',
    'live-preview-width',
    'live-preview-center',
    'live-preview-font',
    'live-preview-line-height',
    'live-preview-typewriter',
  ],
  panel: ['panel-indicator-enabled', 'panel-indicator-box', 'panel-indicator-offset'],
  languages: ['language-mode'],
  languagePackSelection: ['active-language-pack'],
  postprocessEnabled: ['postprocess-enabled'],
  postprocessTranslation: ['postprocess-translate-enabled', 'postprocess-translate-language'],
  postprocessProvider: [
    'postprocess-provider',
    'postprocess-base-url',
    'postprocess-model',
    'postprocess-thinking-level',
    'postprocess-provider-preset-id',
    'postprocess-provider-presets-json',
  ],
  postprocessPromptSelection: ['postprocess-prompt-id'],
  postprocessPrompt: ['postprocess-prompts-json'],
  postprocessReliability: ['postprocess-timeout-sec', 'postprocess-fallback-raw'],
  history: ['history-max-entries'],
} as const;

export const EXCLUDED_RESET_SETTINGS_KEYS = ['postprocess-api-key-fallback'] as const;

export const ALL_RESETTABLE_SETTINGS_KEYS: readonly string[] =
  Object.values(SETTINGS_GROUPS).flat();

export function hasModifiedSetting(
  keys: readonly string[],
  isKeyModified: (key: string) => boolean,
): boolean {
  return keys.some((key) => isKeyModified(key));
}
