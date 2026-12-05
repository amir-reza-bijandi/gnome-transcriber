import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import type {
  PostProcessProvider,
  PromptPreset,
  ProviderPreset,
  ThinkingLevel,
} from '../core/types.js';
import { SETTINGS_GROUPS } from '../core/settingsKeys.js';
import { createGroupResetButton } from './resetHelpers.js';
import {
  addCustomPreset,
  addProviderPreset,
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  deleteCustomPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  mergePromptPresets,
  renameCustomPreset,
  renameProviderPreset,
  resolveActiveProviderPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
  updateProviderPreset,
  type LegacyProviderSettings,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessor,
} from '../postprocess/index.js';
import type { SecretStore } from '../postprocess/secrets.js';
import { openModelPickerDialog } from './modelPickerDialog.js';

const PROVIDERS: readonly { value: PostProcessProvider; label: string }[] = [
  { value: 'openai', label: 'OpenAI-Compatible' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'anthropic', label: 'Anthropic' },
];

const THINKING_LEVELS: readonly { value: ThinkingLevel; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const DEFAULT_BASE_URL_SET = new Set<string>(Object.values(DEFAULT_BASE_URLS));

export function wrapGioPostProcessCancellable(
  gioCancellable: Gio.Cancellable,
): PostProcessCancellable {
  return {
    isCancelled: () => gioCancellable.is_cancelled(),
    onCancel: (listener: () => void) => {
      const id = gioCancellable.connect(listener);
      return () => {
        gioCancellable.disconnect(id);
      };
    },
  };
}

function isValidProvider(value: string): value is PostProcessProvider {
  return value === 'openai' || value === 'gemini' || value === 'anthropic';
}

function isValidThinkingLevel(value: string): value is ThinkingLevel {
  return (
    value === 'off' ||
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high'
  );
}

function readLegacyProviderSettings(settings: Gio.Settings): LegacyProviderSettings {
  const rawProvider = settings.get_string('postprocess-provider');
  const provider: PostProcessProvider = isValidProvider(rawProvider) ? rawProvider : 'openai';
  const rawThinking = settings.get_string('postprocess-thinking-level');
  const thinkingLevel: ThinkingLevel = isValidThinkingLevel(rawThinking) ? rawThinking : 'off';
  return {
    provider,
    baseUrl: settings.get_string('postprocess-base-url') || DEFAULT_BASE_URLS[provider],
    model: settings.get_string('postprocess-model'),
    thinkingLevel,
  };
}

function mirrorProviderPresetToLegacyKeys(settings: Gio.Settings, preset: ProviderPreset): void {
  if (settings.get_string('postprocess-provider') !== preset.provider) {
    settings.set_string('postprocess-provider', preset.provider);
  }
  if (settings.get_string('postprocess-base-url') !== preset.baseUrl) {
    settings.set_string('postprocess-base-url', preset.baseUrl);
  }
  if (settings.get_string('postprocess-model') !== preset.model) {
    settings.set_string('postprocess-model', preset.model);
  }
  if (settings.get_string('postprocess-thinking-level') !== preset.thinkingLevel) {
    settings.set_string('postprocess-thinking-level', preset.thinkingLevel);
  }
}

export function loadPromptPresets(settings: Gio.Settings): PromptPreset[] {
  return mergePromptPresets(settings.get_string('postprocess-prompts-json'));
}

export function getActiveSystemPrompt(settings: Gio.Settings): string | null {
  return resolveActiveSystemPrompt(
    settings.get_string('postprocess-prompts-json'),
    settings.get_string('postprocess-prompt-id'),
  );
}

function promptForPresetName(
  anchor: Gtk.Widget,
  title: string,
  initialName: string,
  confirmLabel: string,
  onConfirm: (name: string) => void,
): void {
  const dialog = new Adw.AlertDialog({
    heading: title,
    close_response: 'cancel',
    default_response: 'confirm',
  });
  dialog.add_response('cancel', 'Cancel');
  dialog.add_response('confirm', confirmLabel);
  dialog.set_response_appearance('confirm', Adw.ResponseAppearance.SUGGESTED);
  dialog.set_response_enabled('confirm', initialName.trim().length > 0);

  const entryGroup = new Adw.PreferencesGroup();
  const entryRow = new Adw.EntryRow({
    title: 'Preset Name',
    text: initialName,
    activates_default: true,
  });
  entryGroup.add(entryRow);
  dialog.set_extra_child(entryGroup);

  entryRow.connect('changed', () => {
    dialog.set_response_enabled('confirm', entryRow.get_text().trim().length > 0);
  });

  dialog.connect('response', (_dlg, responseId: string) => {
    if (responseId !== 'confirm') {
      return;
    }
    const trimmed = entryRow.get_text().trim();
    if (trimmed.length > 0) {
      onConfirm(trimmed);
    }
  });

  dialog.present(anchor);
  entryRow.grab_focus();
}

export async function readActivePostProcessConfig(
  settings: Gio.Settings,
  secretStore: SecretStore,
): Promise<PostProcessConfig> {
  const legacy = readLegacyProviderSettings(settings);
  const activeProvider = resolveActiveProviderPreset(
    settings.get_string('postprocess-provider-presets-json'),
    settings.get_string('postprocess-provider-preset-id'),
    legacy,
  );
  const apiKey = await secretStore.getPresetApiKey(activeProvider.id, activeProvider.provider);

  const promptPresets = loadPromptPresets(settings);
  const activePromptId = settings.get_string('postprocess-prompt-id');
  const activePrompt = promptPresets.find((p) => p.id === activePromptId) ?? promptPresets[0]!;

  return {
    provider: activeProvider.provider,
    baseUrl: activeProvider.baseUrl || DEFAULT_BASE_URLS[activeProvider.provider],
    apiKey,
    model: activeProvider.model,
    thinkingLevel: activeProvider.thinkingLevel,
    systemPrompt: activePrompt.prompt,
    timeoutSec: settings.get_int('postprocess-timeout-sec'),
    providerPresetName: activeProvider.name,
    promptPresetName: activePrompt.name,
  };
}

export function buildPostProcessPage(
  settings: Gio.Settings,
  secretStore: SecretStore,
  postProcessor: PostProcessor,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: 'Post-Processing',
    icon_name: 'document-edit-symbolic',
  });

  let disposed = false;
  let testCancellable: Gio.Cancellable | null = null;
  let apiKeySaveTimeoutId: number | null = null;
  let promptSaveTimeoutId: number | null = null;
  let pendingApiKeySave: {
    presetId: string;
    provider: PostProcessProvider;
    value: string;
  } | null = null;
  let pendingPromptSave: { presetId: string; text: string } | null = null;
  let flushPromptSave: (() => void) | null = null;

  const modelCache = new Map<string, ModelOption[]>();

  const flushPendingApiKeySave = (): void => {
    if (apiKeySaveTimeoutId !== null) {
      GLib.source_remove(apiKeySaveTimeoutId);
      apiKeySaveTimeoutId = null;
    }
    if (pendingApiKeySave) {
      const { presetId, provider, value } = pendingApiKeySave;
      pendingApiKeySave = null;
      void secretStore.setPresetApiKey(presetId, value, provider);
    }
  };

  registerCleanup(() => {
    disposed = true;
    testCancellable?.cancel();
    testCancellable = null;
    flushPendingApiKeySave();
    flushPromptSave?.();
  });

  // --- Master Switch Group ---
  const enableGroup = new Adw.PreferencesGroup();
  const enableRow = new Adw.SwitchRow({
    title: 'Enable Post-Processing',
  });
  settings.bind('postprocess-enabled', enableRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  enableGroup.add(enableRow);
  page.add(enableGroup);

  // --- LLM Provider Group ---
  const providerGroup = new Adw.PreferencesGroup({
    title: 'LLM Provider',
  });

  const addProviderPresetBtn = new Gtk.Button({
    icon_name: 'list-add-symbolic',
    tooltip_text: 'Create provider preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  const renameProviderPresetBtn = new Gtk.Button({
    icon_name: 'document-edit-symbolic',
    tooltip_text: 'Rename provider preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  const deleteProviderPresetBtn = new Gtk.Button({
    icon_name: 'user-trash-symbolic',
    tooltip_text: 'Delete provider preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['destructive-action', 'flat'],
  });

  const providerPresetActionsBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 4,
    valign: Gtk.Align.CENTER,
  });
  providerPresetActionsBox.append(addProviderPresetBtn);
  providerPresetActionsBox.append(renameProviderPresetBtn);
  providerPresetActionsBox.append(deleteProviderPresetBtn);
  providerPresetActionsBox.append(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.postprocessProvider,
      {
        tooltip: 'Reset LLM provider settings to defaults',
        confirm: {
          heading: 'Reset LLM Provider Settings?',
          body: 'This will restore default provider settings and remove custom provider presets. Saved API keys in your keyring will not be deleted.',
          confirmLabel: 'Reset Provider',
        },
      },
      registerCleanup,
    ),
  );
  providerGroup.set_header_suffix(providerPresetActionsBox);

  const loadProviderPresets = (): ProviderPreset[] =>
    ensureProviderPresets(
      settings.get_string('postprocess-provider-presets-json'),
      readLegacyProviderSettings(settings),
    );

  let providerPresets = loadProviderPresets();

  const getActiveProviderPreset = (): ProviderPreset =>
    resolveActiveProviderPreset(
      settings.get_string('postprocess-provider-presets-json'),
      settings.get_string('postprocess-provider-preset-id'),
      readLegacyProviderSettings(settings),
    );

  const providerPresetRow = new Adw.ComboRow({
    title: 'Preset',
    model: Gtk.StringList.new(providerPresets.map((p) => p.name)),
  });

  const providerRow = new Adw.ComboRow({
    title: 'Provider',
    model: Gtk.StringList.new(PROVIDERS.map((p) => p.label)),
  });

  const baseUrlRow = new Adw.EntryRow({
    title: 'Base URL',
  });

  const apiKeyRow = new Adw.PasswordEntryRow({
    title: 'API Key',
    show_apply_button: true,
  });

  const modelRow = new Adw.EntryRow({
    title: 'Model',
  });

  const browseModelsBtn = new Gtk.Button({
    label: 'Browse…',
    tooltip_text: 'Fetch and select a model from the provider',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  modelRow.add_suffix(browseModelsBtn);

  const thinkingRow = new Adw.ComboRow({
    title: 'Thinking Level',
    model: Gtk.StringList.new(THINKING_LEVELS.map((t) => t.label)),
  });

  let syncingProviderUi = false;
  let writingProviderSettingsInternally = false;
  let syncingApiKey = false;
  let apiKeyLoadSeq = 0;

  const withProviderSettingsWrite = (fn: () => void): void => {
    writingProviderSettingsInternally = true;
    try {
      fn();
    } finally {
      writingProviderSettingsInternally = false;
    }
  };

  const setActiveProviderPresetId = (presetId: string): void => {
    if (settings.get_string('postprocess-provider-preset-id') === presetId) {
      return;
    }
    withProviderSettingsWrite(() => {
      settings.set_string('postprocess-provider-preset-id', presetId);
    });
  };

  const loadApiKeyForPreset = (preset: ProviderPreset): void => {
    const seq = ++apiKeyLoadSeq;
    syncingApiKey = true;
    try {
      apiKeyRow.set_text('');
    } finally {
      syncingApiKey = false;
    }
    void secretStore.getPresetApiKey(preset.id, preset.provider).then((key) => {
      if (disposed || seq !== apiKeyLoadSeq) {
        return;
      }
      syncingApiKey = true;
      try {
        apiKeyRow.set_text(key);
      } finally {
        syncingApiKey = false;
      }
    });
  };

  const syncProviderUiFromSettings = (rebuildModel = true, reloadApiKey = true): void => {
    if (syncingProviderUi) {
      return;
    }
    syncingProviderUi = true;
    try {
      providerPresets = loadProviderPresets();
      if (rebuildModel) {
        providerPresetRow.set_model(Gtk.StringList.new(providerPresets.map((p) => p.name)));
      }
      const active = getActiveProviderPreset();
      const presetIdx = providerPresets.findIndex((p) => p.id === active.id);
      if (providerPresetRow.get_selected() !== (presetIdx >= 0 ? presetIdx : 0)) {
        providerPresetRow.set_selected(presetIdx >= 0 ? presetIdx : 0);
      }

      const providerIdx = PROVIDERS.findIndex((p) => p.value === active.provider);
      providerRow.set_selected(providerIdx >= 0 ? providerIdx : 0);

      if (baseUrlRow.get_text() !== active.baseUrl) {
        baseUrlRow.set_text(active.baseUrl);
      }
      if (modelRow.get_text() !== active.model) {
        modelRow.set_text(active.model);
      }

      const thinkingIdx = THINKING_LEVELS.findIndex((t) => t.value === active.thinkingLevel);
      thinkingRow.set_selected(thinkingIdx >= 0 ? thinkingIdx : 0);

      deleteProviderPresetBtn.set_visible(providerPresets.length > 1);

      if (reloadApiKey) {
        loadApiKeyForPreset(active);
      }
    } finally {
      syncingProviderUi = false;
    }
  };

  const persistActiveProviderPatch = (patch: Partial<LegacyProviderSettings>): void => {
    const legacy = readLegacyProviderSettings(settings);
    const active = getActiveProviderPreset();
    const nextJson = updateProviderPreset(
      settings.get_string('postprocess-provider-presets-json'),
      active.id,
      patch,
      legacy,
    );
    withProviderSettingsWrite(() => {
      settings.set_string('postprocess-provider-presets-json', nextJson);
      setActiveProviderPresetId(active.id);
      const updated = resolveActiveProviderPreset(nextJson, active.id, legacy);
      mirrorProviderPresetToLegacyKeys(settings, updated);
    });
    providerPresets = loadProviderPresets();
  };

  syncProviderUiFromSettings(true, true);

  providerPresetRow.connect('notify::selected', () => {
    if (syncingProviderUi) {
      return;
    }
    flushPendingApiKeySave();
    const chosen = providerPresets[providerPresetRow.get_selected()];
    if (!chosen) {
      return;
    }
    withProviderSettingsWrite(() => {
      setActiveProviderPresetId(chosen.id);
      mirrorProviderPresetToLegacyKeys(settings, chosen);
    });
    syncProviderUiFromSettings(false, true);
  });

  providerRow.connect('notify::selected', () => {
    if (syncingProviderUi) {
      return;
    }
    const chosen = PROVIDERS[providerRow.get_selected()];
    if (!chosen) {
      return;
    }
    const active = getActiveProviderPreset();
    if (active.provider !== chosen.value) {
      const currentUrl = active.baseUrl.trim();
      const nextBaseUrl =
        currentUrl.length === 0 || DEFAULT_BASE_URL_SET.has(currentUrl)
          ? DEFAULT_BASE_URLS[chosen.value]
          : active.baseUrl;
      persistActiveProviderPatch({
        provider: chosen.value,
        baseUrl: nextBaseUrl,
      });
      syncProviderUiFromSettings(false, false);
    }
  });

  baseUrlRow.connect('changed', () => {
    if (syncingProviderUi) {
      return;
    }
    const next = baseUrlRow.get_text();
    const active = getActiveProviderPreset();
    if (active.baseUrl !== next) {
      persistActiveProviderPatch({ baseUrl: next });
    }
  });

  apiKeyRow.connect('changed', () => {
    if (syncingApiKey) {
      return;
    }
    const active = getActiveProviderPreset();
    pendingApiKeySave = {
      presetId: active.id,
      provider: active.provider,
      value: apiKeyRow.get_text(),
    };
    if (apiKeySaveTimeoutId !== null) {
      GLib.source_remove(apiKeySaveTimeoutId);
    }
    apiKeySaveTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
      apiKeySaveTimeoutId = null;
      flushPendingApiKeySave();
      return GLib.SOURCE_REMOVE;
    });
  });

  apiKeyRow.connect('apply', () => {
    const active = getActiveProviderPreset();
    pendingApiKeySave = {
      presetId: active.id,
      provider: active.provider,
      value: apiKeyRow.get_text(),
    };
    flushPendingApiKeySave();
  });

  modelRow.connect('changed', () => {
    if (syncingProviderUi) {
      return;
    }
    const next = modelRow.get_text();
    const active = getActiveProviderPreset();
    if (active.model !== next) {
      persistActiveProviderPatch({ model: next });
    }
  });

  browseModelsBtn.connect('clicked', () => {
    flushPendingApiKeySave();
    const active = getActiveProviderPreset();
    openModelPickerDialog({
      anchor: modelRow,
      config: {
        provider: active.provider,
        baseUrl: baseUrlRow.get_text().trim() || DEFAULT_BASE_URLS[active.provider],
        apiKey: apiKeyRow.get_text().trim(),
        timeoutSec: settings.get_int('postprocess-timeout-sec'),
      },
      currentModel: modelRow.get_text(),
      postProcessor,
      cache: modelCache,
      wrapCancellable: wrapGioPostProcessCancellable,
      onSelect: (modelId) => {
        modelRow.set_text(modelId);
      },
    });
  });

  thinkingRow.connect('notify::selected', () => {
    if (syncingProviderUi) {
      return;
    }
    const chosen = THINKING_LEVELS[thinkingRow.get_selected()];
    const active = getActiveProviderPreset();
    if (chosen && active.thinkingLevel !== chosen.value) {
      persistActiveProviderPatch({ thinkingLevel: chosen.value });
    }
  });

  addProviderPresetBtn.connect('clicked', () => {
    flushPendingApiKeySave();
    const active = getActiveProviderPreset();
    const legacy = readLegacyProviderSettings(settings);
    promptForPresetName(providerPresetRow, 'New Provider Preset', '', 'Create', (name) => {
      const { nextJson, created } = addProviderPreset(
        settings.get_string('postprocess-provider-presets-json'),
        name,
        {
          provider: active.provider,
          baseUrl: active.baseUrl,
          model: active.model,
          thinkingLevel: active.thinkingLevel,
        },
        legacy,
      );
      withProviderSettingsWrite(() => {
        settings.set_string('postprocess-provider-presets-json', nextJson);
        setActiveProviderPresetId(created.id);
        mirrorProviderPresetToLegacyKeys(settings, created);
      });
      syncProviderUiFromSettings(true, true);
    });
  });

  renameProviderPresetBtn.connect('clicked', () => {
    flushPendingApiKeySave();
    const active = getActiveProviderPreset();
    const legacy = readLegacyProviderSettings(settings);
    promptForPresetName(
      providerPresetRow,
      'Rename Provider Preset',
      active.name,
      'Rename',
      (name) => {
        const nextJson = renameProviderPreset(
          settings.get_string('postprocess-provider-presets-json'),
          active.id,
          name,
          legacy,
        );
        withProviderSettingsWrite(() => {
          settings.set_string('postprocess-provider-presets-json', nextJson);
        });
        syncProviderUiFromSettings(true, false);
      },
    );
  });

  deleteProviderPresetBtn.connect('clicked', () => {
    pendingApiKeySave = null;
    if (apiKeySaveTimeoutId !== null) {
      GLib.source_remove(apiKeySaveTimeoutId);
      apiKeySaveTimeoutId = null;
    }
    const active = getActiveProviderPreset();
    if (providerPresets.length <= 1) {
      return;
    }
    const legacy = readLegacyProviderSettings(settings);
    const { nextJson, nextActiveId } = deleteProviderPreset(
      settings.get_string('postprocess-provider-presets-json'),
      active.id,
      active.id,
      legacy,
    );
    void secretStore.deletePresetApiKey(active.id);
    withProviderSettingsWrite(() => {
      settings.set_string('postprocess-provider-presets-json', nextJson);
      setActiveProviderPresetId(nextActiveId);
      const nextActive = resolveActiveProviderPreset(nextJson, nextActiveId, legacy);
      mirrorProviderPresetToLegacyKeys(settings, nextActive);
    });
    syncProviderUiFromSettings(true, true);
  });

  const handleExternalProviderChange = (rebuildModel: boolean): void => {
    if (writingProviderSettingsInternally || syncingProviderUi) {
      return;
    }
    pendingApiKeySave = null;
    if (apiKeySaveTimeoutId !== null) {
      GLib.source_remove(apiKeySaveTimeoutId);
      apiKeySaveTimeoutId = null;
    }
    syncProviderUiFromSettings(rebuildModel, true);
  };

  const providerSignalIds = [
    settings.connect('changed::postprocess-provider-preset-id', () => {
      handleExternalProviderChange(false);
    }),
    settings.connect('changed::postprocess-provider-presets-json', () => {
      handleExternalProviderChange(true);
    }),
    settings.connect('changed::postprocess-provider', () => {
      handleExternalProviderChange(true);
    }),
    settings.connect('changed::postprocess-base-url', () => {
      handleExternalProviderChange(true);
    }),
    settings.connect('changed::postprocess-model', () => {
      handleExternalProviderChange(true);
    }),
    settings.connect('changed::postprocess-thinking-level', () => {
      handleExternalProviderChange(true);
    }),
  ];
  registerCleanup(() => {
    for (const id of providerSignalIds) {
      settings.disconnect(id);
    }
  });

  const testRow = new Adw.ActionRow({ use_markup: false });
  testRow.set_title('Connection Test');

  const testSpinner = new Gtk.Spinner({
    valign: Gtk.Align.CENTER,
    visible: false,
  });

  const testButton = new Gtk.Button({
    label: 'Test',
    valign: Gtk.Align.CENTER,
    css_classes: ['suggested-action'],
  });

  testRow.add_suffix(testSpinner);
  testRow.add_suffix(testButton);

  providerGroup.add(providerPresetRow);
  providerGroup.add(providerRow);
  providerGroup.add(baseUrlRow);
  providerGroup.add(apiKeyRow);
  providerGroup.add(modelRow);
  providerGroup.add(thinkingRow);
  providerGroup.add(testRow);
  page.add(providerGroup);

  // --- Prompt Group ---
  const promptGroup = new Adw.PreferencesGroup({
    title: 'Prompt',
  });

  let presets = loadPromptPresets(settings);

  const presetRow = new Adw.ComboRow({
    title: 'Preset',
    model: Gtk.StringList.new(presets.map((p) => p.name)),
  });

  const addPresetBtn = new Gtk.Button({
    icon_name: 'list-add-symbolic',
    tooltip_text: 'Create new preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  const renamePresetBtn = new Gtk.Button({
    icon_name: 'document-edit-symbolic',
    tooltip_text: 'Rename custom preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  const deletePresetBtn = new Gtk.Button({
    icon_name: 'user-trash-symbolic',
    tooltip_text: 'Delete custom preset',
    valign: Gtk.Align.CENTER,
    css_classes: ['destructive-action', 'flat'],
  });
  const resetPresetBtn = new Gtk.Button({
    label: 'Reset',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });

  const presetActionsBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 4,
    valign: Gtk.Align.CENTER,
  });
  presetActionsBox.append(addPresetBtn);
  presetActionsBox.append(renamePresetBtn);
  presetActionsBox.append(deletePresetBtn);
  presetActionsBox.append(resetPresetBtn);
  presetActionsBox.append(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.postprocessPrompt,
      {
        tooltip: 'Reset all prompt presets to defaults',
        confirm: {
          heading: 'Reset Prompt Presets?',
          body: 'This will restore all built-in prompts to their defaults and remove custom prompt presets.',
          confirmLabel: 'Reset Prompts',
        },
      },
      registerCleanup,
    ),
  );
  promptGroup.set_header_suffix(presetActionsBox);

  const promptBuffer = new Gtk.TextBuffer();
  const promptTextView = new Gtk.TextView({
    buffer: promptBuffer,
    wrap_mode: Gtk.WrapMode.WORD_CHAR,
    top_margin: 12,
    bottom_margin: 12,
    left_margin: 12,
    right_margin: 12,
    css_classes: ['inline'],
  });

  const promptScrolled = new Gtk.ScrolledWindow({
    min_content_height: 140,
    max_content_height: 260,
    vexpand: true,
    hexpand: true,
    has_frame: false,
    child: promptTextView,
  });

  const promptEditorRow = new Adw.PreferencesRow({
    activatable: false,
    focusable: false,
    overflow: Gtk.Overflow.HIDDEN,
    child: promptScrolled,
  });

  let syncingPrompt = false;
  let writingPromptSettingsInternally = false;

  const withPromptSettingsWrite = (fn: () => void): void => {
    writingPromptSettingsInternally = true;
    try {
      fn();
    } finally {
      writingPromptSettingsInternally = false;
    }
  };

  const getSelectedPreset = (): PromptPreset => {
    const activeId = settings.get_string('postprocess-prompt-id');
    return presets.find((p) => p.id === activeId) ?? presets[0]!;
  };

  const updatePresetActionButtons = (): void => {
    const selected = getSelectedPreset();
    const builtInDefault = DEFAULT_PROMPT_PRESETS.find((p) => p.id === selected.id);
    const isCustom = !builtInDefault;
    renamePresetBtn.set_visible(isCustom);
    deletePresetBtn.set_visible(isCustom);
    resetPresetBtn.set_visible(
      builtInDefault !== undefined && selected.prompt !== builtInDefault.prompt,
    );
  };

  const syncPromptEditorFromSettings = (rebuildModel = true): void => {
    if (syncingPrompt) {
      return;
    }
    syncingPrompt = true;
    try {
      presets = loadPromptPresets(settings);
      if (rebuildModel) {
        presetRow.set_model(Gtk.StringList.new(presets.map((p) => p.name)));
      }
      const selected = getSelectedPreset();
      const idx = presets.findIndex((p) => p.id === selected.id);
      if (presetRow.get_selected() !== (idx >= 0 ? idx : 0)) {
        presetRow.set_selected(idx >= 0 ? idx : 0);
      }
      promptBuffer.set_text(selected.prompt, -1);
      updatePresetActionButtons();
    } finally {
      syncingPrompt = false;
    }
  };
  syncPromptEditorFromSettings(true);

  const persistPresetPrompt = (presetId: string, promptText: string): void => {
    const nextJson = updatePresetPrompt(
      settings.get_string('postprocess-prompts-json'),
      presetId,
      promptText,
    );
    withPromptSettingsWrite(() => {
      settings.set_string('postprocess-prompts-json', nextJson);
    });
    presets = loadPromptPresets(settings);
    updatePresetActionButtons();
  };

  const flushPendingPrompt = (): void => {
    if (promptSaveTimeoutId !== null) {
      GLib.source_remove(promptSaveTimeoutId);
      promptSaveTimeoutId = null;
    }
    if (pendingPromptSave) {
      const { presetId, text } = pendingPromptSave;
      pendingPromptSave = null;
      persistPresetPrompt(presetId, text);
    }
  };
  flushPromptSave = flushPendingPrompt;

  presetRow.connect('notify::selected', () => {
    if (syncingPrompt) {
      return;
    }
    flushPendingPrompt();
    const chosen = presets[presetRow.get_selected()];
    if (!chosen) {
      return;
    }
    syncingPrompt = true;
    try {
      if (settings.get_string('postprocess-prompt-id') !== chosen.id) {
        settings.set_string('postprocess-prompt-id', chosen.id);
      }
      promptBuffer.set_text(chosen.prompt, -1);
      updatePresetActionButtons();
    } finally {
      syncingPrompt = false;
    }
  });

  promptBuffer.connect('changed', () => {
    if (syncingPrompt) {
      return;
    }
    const selected = getSelectedPreset();
    const text = promptBuffer.get_text(
      promptBuffer.get_start_iter(),
      promptBuffer.get_end_iter(),
      true,
    );
    pendingPromptSave = { presetId: selected.id, text };
    if (promptSaveTimeoutId !== null) {
      GLib.source_remove(promptSaveTimeoutId);
    }
    promptSaveTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
      promptSaveTimeoutId = null;
      flushPendingPrompt();
      return GLib.SOURCE_REMOVE;
    });
  });

  addPresetBtn.connect('clicked', () => {
    flushPendingPrompt();
    const currentPrompt = promptBuffer.get_text(
      promptBuffer.get_start_iter(),
      promptBuffer.get_end_iter(),
      true,
    );
    promptForPresetName(presetRow, 'New Prompt Preset', '', 'Create', (name) => {
      const { nextJson, created } = addCustomPreset(
        settings.get_string('postprocess-prompts-json'),
        name,
        currentPrompt,
      );
      withPromptSettingsWrite(() => {
        settings.set_string('postprocess-prompts-json', nextJson);
        settings.set_string('postprocess-prompt-id', created.id);
      });
      syncPromptEditorFromSettings();
    });
  });

  renamePresetBtn.connect('clicked', () => {
    flushPendingPrompt();
    const selected = getSelectedPreset();
    if (DEFAULT_PROMPT_PRESETS.some((p) => p.id === selected.id)) {
      return;
    }
    promptForPresetName(presetRow, 'Rename Prompt Preset', selected.name, 'Rename', (name) => {
      const nextJson = renameCustomPreset(
        settings.get_string('postprocess-prompts-json'),
        selected.id,
        name,
      );
      withPromptSettingsWrite(() => {
        settings.set_string('postprocess-prompts-json', nextJson);
      });
      syncPromptEditorFromSettings();
    });
  });

  deletePresetBtn.connect('clicked', () => {
    pendingPromptSave = null;
    if (promptSaveTimeoutId !== null) {
      GLib.source_remove(promptSaveTimeoutId);
      promptSaveTimeoutId = null;
    }
    const selected = getSelectedPreset();
    if (DEFAULT_PROMPT_PRESETS.some((p) => p.id === selected.id)) {
      return;
    }
    const { nextJson, nextActiveId } = deleteCustomPreset(
      settings.get_string('postprocess-prompts-json'),
      selected.id,
      settings.get_string('postprocess-prompt-id'),
    );
    withPromptSettingsWrite(() => {
      settings.set_string('postprocess-prompts-json', nextJson);
      settings.set_string('postprocess-prompt-id', nextActiveId);
    });
    syncPromptEditorFromSettings();
  });

  resetPresetBtn.connect('clicked', () => {
    pendingPromptSave = null;
    if (promptSaveTimeoutId !== null) {
      GLib.source_remove(promptSaveTimeoutId);
      promptSaveTimeoutId = null;
    }
    const selected = getSelectedPreset();
    const builtIn = DEFAULT_PROMPT_PRESETS.find((p) => p.id === selected.id);
    if (!builtIn) {
      return;
    }
    persistPresetPrompt(builtIn.id, builtIn.prompt);
    syncPromptEditorFromSettings();
  });

  const handleExternalPromptChange = (rebuildModel: boolean): void => {
    if (writingPromptSettingsInternally || syncingPrompt) {
      return;
    }
    pendingPromptSave = null;
    if (promptSaveTimeoutId !== null) {
      GLib.source_remove(promptSaveTimeoutId);
      promptSaveTimeoutId = null;
    }
    syncPromptEditorFromSettings(rebuildModel);
  };

  const promptIdChangedId = settings.connect('changed::postprocess-prompt-id', () => {
    handleExternalPromptChange(false);
  });
  const promptsJsonChangedId = settings.connect('changed::postprocess-prompts-json', () => {
    handleExternalPromptChange(true);
  });
  registerCleanup(() => {
    settings.disconnect(promptIdChangedId);
    settings.disconnect(promptsJsonChangedId);
  });

  promptGroup.add(presetRow);
  promptGroup.add(promptEditorRow);
  page.add(promptGroup);

  // --- Reliability Group ---
  const reliabilityGroup = new Adw.PreferencesGroup({
    title: 'Reliability',
  });
  reliabilityGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.postprocessReliability,
      { tooltip: 'Reset reliability settings to defaults' },
      registerCleanup,
    ),
  );

  const timeoutRow = new Adw.SpinRow({
    title: 'Request Timeout (seconds)',
    adjustment: new Gtk.Adjustment({
      lower: 5,
      upper: 120,
      step_increment: 5,
      page_increment: 15,
      value: settings.get_int('postprocess-timeout-sec'),
    }),
  });
  settings.bind('postprocess-timeout-sec', timeoutRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  reliabilityGroup.add(timeoutRow);

  const fallbackRow = new Adw.SwitchRow({
    title: 'Fallback to Raw Text on Failure',
  });
  settings.bind('postprocess-fallback-raw', fallbackRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  reliabilityGroup.add(fallbackRow);

  testButton.connect('clicked', () => {
    flushPendingApiKeySave();
    testCancellable?.cancel();

    const cancellable = new Gio.Cancellable();
    testCancellable = cancellable;

    testButton.set_sensitive(false);
    testSpinner.set_visible(true);
    testSpinner.start();
    testRow.set_subtitle('Testing connection…');

    const active = getActiveProviderPreset();
    const currentPrompt = promptBuffer.get_text(
      promptBuffer.get_start_iter(),
      promptBuffer.get_end_iter(),
      true,
    );

    const config: PostProcessConfig = {
      provider: active.provider,
      baseUrl: baseUrlRow.get_text().trim() || DEFAULT_BASE_URLS[active.provider],
      apiKey: apiKeyRow.get_text().trim(),
      model: modelRow.get_text().trim(),
      thinkingLevel: active.thinkingLevel,
      systemPrompt: currentPrompt,
      timeoutSec: settings.get_int('postprocess-timeout-sec'),
    };

    void postProcessor
      .testConnection(config, wrapGioPostProcessCancellable(cancellable))
      .then((result) => {
        if (disposed || cancellable.is_cancelled()) {
          return;
        }
        if (result.ok) {
          testRow.set_subtitle(`Connected (${result.latencyMs} ms)`);
        } else {
          const detail = result.error ?? 'Unknown error';
          testRow.set_subtitle(`Failed (${result.latencyMs} ms): ${detail}`);
        }
      })
      .finally(() => {
        if (testCancellable === cancellable) {
          testCancellable = null;
        }
        if (!disposed) {
          testSpinner.stop();
          testSpinner.set_visible(false);
          testButton.set_sensitive(true);
        }
      });
  });

  page.add(reliabilityGroup);

  return page;
}
