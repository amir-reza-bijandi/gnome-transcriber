import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import type { PostProcessProvider, PromptPreset, ThinkingLevel } from '../core/types.js';
import {
  addCustomPreset,
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  deleteCustomPreset,
  mergePromptPresets,
  renameCustomPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessor,
} from '../postprocess/index.js';
import type { SecretStore } from '../postprocess/secrets.js';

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

export function loadPromptPresets(settings: Gio.Settings): PromptPreset[] {
  return mergePromptPresets(settings.get_string('postprocess-prompts-json'));
}

export function getActiveSystemPrompt(settings: Gio.Settings): string {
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
  const root = anchor.get_root();
  const dialog = new Gtk.Window({
    title,
    modal: true,
    resizable: false,
    default_width: 360,
  });
  if (root instanceof Gtk.Window) {
    dialog.set_transient_for(root);
  }

  const box = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 12,
    margin_top: 18,
    margin_bottom: 18,
    margin_start: 18,
    margin_end: 18,
  });

  const entry = new Gtk.Entry({
    text: initialName,
    placeholder_text: 'Preset name',
    activates_default: true,
  });
  box.append(entry);

  const actions = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 8,
    halign: Gtk.Align.END,
  });

  const cancelBtn = new Gtk.Button({ label: 'Cancel' });
  const confirmBtn = new Gtk.Button({
    label: confirmLabel,
    css_classes: ['suggested-action'],
    sensitive: initialName.trim().length > 0,
  });

  entry.connect('changed', () => {
    confirmBtn.set_sensitive(entry.get_text().trim().length > 0);
  });

  const submit = (): void => {
    const trimmed = entry.get_text().trim();
    if (trimmed.length === 0) {
      return;
    }
    dialog.close();
    onConfirm(trimmed);
  };

  cancelBtn.connect('clicked', () => dialog.close());
  confirmBtn.connect('clicked', submit);
  entry.connect('activate', submit);

  actions.append(cancelBtn);
  actions.append(confirmBtn);
  box.append(actions);
  dialog.set_child(box);
  dialog.present();
  entry.grab_focus();
}

export async function readActivePostProcessConfig(
  settings: Gio.Settings,
  secretStore: SecretStore,
): Promise<PostProcessConfig> {
  const rawProvider = settings.get_string('postprocess-provider');
  const provider: PostProcessProvider = isValidProvider(rawProvider) ? rawProvider : 'openai';
  const rawThinking = settings.get_string('postprocess-thinking-level');
  const thinkingLevel: ThinkingLevel = isValidThinkingLevel(rawThinking) ? rawThinking : 'off';
  const apiKey = await secretStore.getApiKey(provider);

  return {
    provider,
    baseUrl: settings.get_string('postprocess-base-url') || DEFAULT_BASE_URLS[provider],
    apiKey,
    model: settings.get_string('postprocess-model'),
    thinkingLevel,
    systemPrompt: getActiveSystemPrompt(settings),
    timeoutSec: settings.get_int('postprocess-timeout-sec'),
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
  let pendingApiKeySave: { provider: PostProcessProvider; value: string } | null = null;
  let pendingPromptSave: { presetId: string; text: string } | null = null;
  let flushPromptSave: (() => void) | null = null;

  const getCurrentProvider = (): PostProcessProvider => {
    const value = settings.get_string('postprocess-provider');
    return isValidProvider(value) ? value : 'openai';
  };

  const flushPendingApiKeySave = (): void => {
    if (apiKeySaveTimeoutId !== null) {
      GLib.source_remove(apiKeySaveTimeoutId);
      apiKeySaveTimeoutId = null;
    }
    if (pendingApiKeySave) {
      const { provider, value } = pendingApiKeySave;
      pendingApiKeySave = null;
      void secretStore.setApiKey(provider, value);
    }
  };

  registerCleanup(() => {
    disposed = true;
    testCancellable?.cancel();
    testCancellable = null;
    flushPendingApiKeySave();
    flushPromptSave?.();
  });

  // --- Provider & Model Group ---
  const providerGroup = new Adw.PreferencesGroup({
    title: 'LLM Provider',
    description:
      'Optionally clean up raw transcriptions with an OpenAI-compatible, Gemini, or Anthropic model.',
  });

  const enableRow = new Adw.SwitchRow({
    title: 'Enable Post-Processing',
    subtitle: 'Send local transcriptions to the configured LLM before output',
  });
  settings.bind('postprocess-enabled', enableRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  providerGroup.add(enableRow);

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

  const thinkingRow = new Adw.ComboRow({
    title: 'Thinking Level',
    subtitle: 'Unified reasoning effort mapped to each provider’s native parameter',
    model: Gtk.StringList.new(THINKING_LEVELS.map((t) => t.label)),
  });

  let syncingApiKey = false;
  let apiKeyLoadSeq = 0;

  const loadApiKeyForProvider = (provider: PostProcessProvider): void => {
    const seq = ++apiKeyLoadSeq;
    void secretStore.getApiKey(provider).then((key) => {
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

  let syncingProvider = false;
  const syncProviderFromSettings = (): void => {
    syncingProvider = true;
    try {
      const current = getCurrentProvider();
      const idx = PROVIDERS.findIndex((p) => p.value === current);
      providerRow.set_selected(idx >= 0 ? idx : 0);
    } finally {
      syncingProvider = false;
    }
  };
  syncProviderFromSettings();

  providerRow.connect('notify::selected', () => {
    if (syncingProvider) {
      return;
    }
    const chosen = PROVIDERS[providerRow.get_selected()];
    if (!chosen) {
      return;
    }
    const previous = getCurrentProvider();
    if (previous !== chosen.value) {
      flushPendingApiKeySave();
      settings.set_string('postprocess-provider', chosen.value);

      const currentUrl = settings.get_string('postprocess-base-url').trim();
      if (currentUrl.length === 0 || DEFAULT_BASE_URL_SET.has(currentUrl)) {
        settings.set_string('postprocess-base-url', DEFAULT_BASE_URLS[chosen.value]);
      }

      loadApiKeyForProvider(chosen.value);
    }
  });

  const providerChangedId = settings.connect('changed::postprocess-provider', () => {
    syncProviderFromSettings();
    loadApiKeyForProvider(getCurrentProvider());
  });
  registerCleanup(() => {
    settings.disconnect(providerChangedId);
  });

  // Base URL sync
  let syncingBaseUrl = false;
  const syncBaseUrlFromSettings = (): void => {
    syncingBaseUrl = true;
    try {
      baseUrlRow.set_text(settings.get_string('postprocess-base-url'));
    } finally {
      syncingBaseUrl = false;
    }
  };
  syncBaseUrlFromSettings();

  baseUrlRow.connect('changed', () => {
    if (syncingBaseUrl) {
      return;
    }
    const next = baseUrlRow.get_text();
    if (settings.get_string('postprocess-base-url') !== next) {
      settings.set_string('postprocess-base-url', next);
    }
  });

  const baseUrlChangedId = settings.connect('changed::postprocess-base-url', () => {
    if (baseUrlRow.get_text() !== settings.get_string('postprocess-base-url')) {
      syncBaseUrlFromSettings();
    }
  });
  registerCleanup(() => {
    settings.disconnect(baseUrlChangedId);
  });

  // API Key sync (debounced on change + immediate on apply)
  loadApiKeyForProvider(getCurrentProvider());

  apiKeyRow.connect('changed', () => {
    if (syncingApiKey) {
      return;
    }
    pendingApiKeySave = {
      provider: getCurrentProvider(),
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
    pendingApiKeySave = {
      provider: getCurrentProvider(),
      value: apiKeyRow.get_text(),
    };
    flushPendingApiKeySave();
  });

  // Model sync
  let syncingModel = false;
  const syncModelFromSettings = (): void => {
    syncingModel = true;
    try {
      modelRow.set_text(settings.get_string('postprocess-model'));
    } finally {
      syncingModel = false;
    }
  };
  syncModelFromSettings();

  modelRow.connect('changed', () => {
    if (syncingModel) {
      return;
    }
    const next = modelRow.get_text();
    if (settings.get_string('postprocess-model') !== next) {
      settings.set_string('postprocess-model', next);
    }
  });

  const modelChangedId = settings.connect('changed::postprocess-model', () => {
    if (modelRow.get_text() !== settings.get_string('postprocess-model')) {
      syncModelFromSettings();
    }
  });
  registerCleanup(() => {
    settings.disconnect(modelChangedId);
  });

  // Thinking level sync
  let syncingThinking = false;
  const syncThinkingFromSettings = (): void => {
    syncingThinking = true;
    try {
      const current = settings.get_string('postprocess-thinking-level');
      const idx = THINKING_LEVELS.findIndex((t) => t.value === current);
      thinkingRow.set_selected(idx >= 0 ? idx : 0);
    } finally {
      syncingThinking = false;
    }
  };
  syncThinkingFromSettings();

  thinkingRow.connect('notify::selected', () => {
    if (syncingThinking) {
      return;
    }
    const chosen = THINKING_LEVELS[thinkingRow.get_selected()];
    if (chosen && settings.get_string('postprocess-thinking-level') !== chosen.value) {
      settings.set_string('postprocess-thinking-level', chosen.value);
    }
  });

  const thinkingChangedId = settings.connect(
    'changed::postprocess-thinking-level',
    syncThinkingFromSettings,
  );
  registerCleanup(() => {
    settings.disconnect(thinkingChangedId);
  });

  providerGroup.add(providerRow);
  providerGroup.add(baseUrlRow);
  providerGroup.add(apiKeyRow);
  providerGroup.add(modelRow);
  providerGroup.add(thinkingRow);
  page.add(providerGroup);

  // --- System Prompt Group ---
  const promptGroup = new Adw.PreferencesGroup({
    title: 'System Prompt',
    description: 'Choose a prompt preset and customize the instructions sent to the LLM.',
  });

  let presets = loadPromptPresets(settings);

  const presetRow = new Adw.ComboRow({
    title: 'Prompt Preset',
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
    label: 'Reset Preset',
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
  promptGroup.set_header_suffix(presetActionsBox);

  const promptBuffer = new Gtk.TextBuffer();
  const promptTextView = new Gtk.TextView({
    buffer: promptBuffer,
    wrap_mode: Gtk.WrapMode.WORD_CHAR,
    top_margin: 8,
    bottom_margin: 8,
    left_margin: 10,
    right_margin: 10,
  });

  const promptScrolled = new Gtk.ScrolledWindow({
    min_content_height: 140,
    max_content_height: 260,
    vexpand: true,
    hexpand: true,
    has_frame: true,
    child: promptTextView,
  });

  const promptEditorBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 6,
    margin_top: 8,
    margin_bottom: 8,
    margin_start: 12,
    margin_end: 12,
  });
  promptEditorBox.append(
    new Gtk.Label({
      label: 'System Prompt Text',
      xalign: 0,
      css_classes: ['caption-heading', 'dim-label'],
    }),
  );
  promptEditorBox.append(promptScrolled);

  const promptEditorRow = new Adw.PreferencesRow({
    activatable: false,
    child: promptEditorBox,
  });

  let syncingPrompt = false;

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

  const syncPromptEditorFromSettings = (): void => {
    syncingPrompt = true;
    try {
      presets = loadPromptPresets(settings);
      presetRow.set_model(Gtk.StringList.new(presets.map((p) => p.name)));
      const selected = getSelectedPreset();
      const idx = presets.findIndex((p) => p.id === selected.id);
      presetRow.set_selected(idx >= 0 ? idx : 0);
      promptBuffer.set_text(selected.prompt, -1);
      updatePresetActionButtons();
    } finally {
      syncingPrompt = false;
    }
  };
  syncPromptEditorFromSettings();

  const persistPresetPrompt = (presetId: string, promptText: string): void => {
    const nextJson = updatePresetPrompt(
      settings.get_string('postprocess-prompts-json'),
      presetId,
      promptText,
    );
    settings.set_string('postprocess-prompts-json', nextJson);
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
    if (settings.get_string('postprocess-prompt-id') !== chosen.id) {
      settings.set_string('postprocess-prompt-id', chosen.id);
    }
    syncingPrompt = true;
    try {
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
      settings.set_string('postprocess-prompts-json', nextJson);
      settings.set_string('postprocess-prompt-id', created.id);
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
      settings.set_string('postprocess-prompts-json', nextJson);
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
    settings.set_string('postprocess-prompts-json', nextJson);
    settings.set_string('postprocess-prompt-id', nextActiveId);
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

  const promptIdChangedId = settings.connect(
    'changed::postprocess-prompt-id',
    syncPromptEditorFromSettings,
  );
  registerCleanup(() => {
    settings.disconnect(promptIdChangedId);
  });

  promptGroup.add(presetRow);
  promptGroup.add(promptEditorRow);
  page.add(promptGroup);

  // --- Reliability & Connection Test Group ---
  const reliabilityGroup = new Adw.PreferencesGroup({
    title: 'Reliability & Connection Test',
  });

  const timeoutRow = new Adw.SpinRow({
    title: 'Request Timeout (seconds)',
    subtitle: 'Abort post-processing request after this duration',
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
    subtitle: 'Output raw local transcription when LLM post-processing fails',
  });
  settings.bind('postprocess-fallback-raw', fallbackRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  reliabilityGroup.add(fallbackRow);

  const testRow = new Adw.ActionRow({ use_markup: false });
  testRow.set_title('Connection Test');
  testRow.set_subtitle('Verify endpoint, API key, model, and thinking level configuration');

  const testSpinner = new Gtk.Spinner({
    valign: Gtk.Align.CENTER,
    visible: false,
  });

  const testButton = new Gtk.Button({
    label: 'Test Connection',
    valign: Gtk.Align.CENTER,
    css_classes: ['suggested-action'],
  });

  testRow.add_suffix(testSpinner);
  testRow.add_suffix(testButton);

  testButton.connect('clicked', () => {
    flushPendingApiKeySave();
    testCancellable?.cancel();

    const cancellable = new Gio.Cancellable();
    testCancellable = cancellable;

    testButton.set_sensitive(false);
    testSpinner.set_visible(true);
    testSpinner.start();
    testRow.set_subtitle('Testing connection…');

    const provider = getCurrentProvider();
    const rawThinking = settings.get_string('postprocess-thinking-level');
    const thinkingLevel: ThinkingLevel = isValidThinkingLevel(rawThinking) ? rawThinking : 'off';
    const currentPrompt = promptBuffer.get_text(
      promptBuffer.get_start_iter(),
      promptBuffer.get_end_iter(),
      true,
    );

    const config: PostProcessConfig = {
      provider,
      baseUrl: baseUrlRow.get_text().trim() || DEFAULT_BASE_URLS[provider],
      apiKey: apiKeyRow.get_text().trim(),
      model: modelRow.get_text().trim(),
      thinkingLevel,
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

  reliabilityGroup.add(testRow);
  page.add(reliabilityGroup);

  return page;
}
