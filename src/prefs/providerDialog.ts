import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import {
  DEFAULT_BASE_URLS,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessor,
  type PostProcessProvider,
  type ProviderPreset,
  type ThinkingLevel,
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

export interface ProviderDialogResult {
  name: string;
  provider: PostProcessProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

export interface ProviderDialogOptions {
  anchor: Gtk.Widget;
  mode: 'add' | 'edit';
  existing?: ProviderPreset;
  timeoutSec: number;
  secretStore: SecretStore;
  postProcessor: PostProcessor;
  modelCache: Map<string, ModelOption[]>;
  wrapCancellable: (gio: Gio.Cancellable) => PostProcessCancellable;
  registerDialogCleanup?: (fn: () => void) => () => void;
  onSave: (result: ProviderDialogResult) => void;
}

export function openProviderDialog(options: ProviderDialogOptions): void {
  const {
    anchor,
    mode,
    existing,
    timeoutSec,
    secretStore,
    postProcessor,
    modelCache,
    wrapCancellable,
    registerDialogCleanup,
    onSave,
  } = options;

  const dialog = new Adw.Dialog({
    title: mode === 'add' ? 'Add LLM Provider' : 'Edit LLM Provider',
    content_width: 480,
  });

  const toolbarView = new Adw.ToolbarView();
  const headerBar = new Adw.HeaderBar({
    show_start_title_buttons: false,
    show_end_title_buttons: false,
  });

  const cancelBtn = new Gtk.Button({
    label: 'Cancel',
  });
  const saveBtn = new Gtk.Button({
    label: mode === 'add' ? 'Add' : 'Save',
    css_classes: ['suggested-action'],
  });
  headerBar.pack_start(cancelBtn);
  headerBar.pack_end(saveBtn);
  toolbarView.add_top_bar(headerBar);

  const contentBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 12,
    margin_top: 16,
    margin_bottom: 16,
    margin_start: 16,
    margin_end: 16,
  });

  const initialProvider: PostProcessProvider = existing?.provider ?? 'openai';
  const initialBaseUrl = existing?.baseUrl || DEFAULT_BASE_URLS[initialProvider];
  const initialModel = existing?.model ?? '';
  const initialThinking: ThinkingLevel = existing?.thinkingLevel ?? 'off';

  const formGroup = new Adw.PreferencesGroup();

  const nameRow = new Adw.EntryRow({
    title: 'Name',
    text: existing?.name ?? '',
  });

  const providerRow = new Adw.ComboRow({
    title: 'Provider',
    model: Gtk.StringList.new(PROVIDERS.map((p) => p.label)),
  });
  const providerIdx = PROVIDERS.findIndex((p) => p.value === initialProvider);
  providerRow.set_selected(providerIdx >= 0 ? providerIdx : 0);

  const baseUrlRow = new Adw.EntryRow({
    title: 'Base URL',
    text: initialBaseUrl,
  });

  const apiKeyRow = new Adw.PasswordEntryRow({
    title: 'API Key',
  });

  const modelRow = new Adw.EntryRow({
    title: 'Model',
    text: initialModel,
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
  const thinkingIdx = THINKING_LEVELS.findIndex((t) => t.value === initialThinking);
  thinkingRow.set_selected(thinkingIdx >= 0 ? thinkingIdx : 0);

  formGroup.add(nameRow);
  formGroup.add(providerRow);
  formGroup.add(baseUrlRow);
  formGroup.add(apiKeyRow);
  formGroup.add(modelRow);
  formGroup.add(thinkingRow);
  contentBox.append(formGroup);

  const statusBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 8,
    visible: false,
  });
  const statusSpinner = new Gtk.Spinner({
    valign: Gtk.Align.CENTER,
    visible: false,
  });
  const statusLabel = new Gtk.Label({
    label: '',
    xalign: 0,
    wrap: true,
    hexpand: true,
    css_classes: ['caption', 'dim-label'],
  });
  statusBox.append(statusSpinner);
  statusBox.append(statusLabel);
  contentBox.append(statusBox);

  toolbarView.set_content(contentBox);
  dialog.set_child(toolbarView);

  let closed = false;
  let testing = false;
  let loadingApiKey = mode === 'edit' && existing !== undefined;
  let initialApiKey = '';
  let testCancellable: Gio.Cancellable | null = null;

  const getSelectedProvider = (): PostProcessProvider =>
    PROVIDERS[providerRow.get_selected()]?.value ?? 'openai';

  const getSelectedThinking = (): ThinkingLevel =>
    THINKING_LEVELS[thinkingRow.get_selected()]?.value ?? 'off';

  const updateSaveSensitive = (): void => {
    saveBtn.set_sensitive(!testing && !loadingApiKey && nameRow.get_text().trim().length > 0);
  };

  const setTestingUi = (isTesting: boolean): void => {
    testing = isTesting;
    formGroup.set_sensitive(!isTesting);
    updateSaveSensitive();
    if (isTesting) {
      statusBox.set_visible(true);
      statusSpinner.set_visible(true);
      statusSpinner.start();
      statusLabel.remove_css_class('error');
      statusLabel.add_css_class('dim-label');
      statusLabel.set_label('Testing connection…');
    } else {
      statusSpinner.stop();
      statusSpinner.set_visible(false);
    }
  };

  const showError = (message: string): void => {
    statusBox.set_visible(true);
    statusSpinner.stop();
    statusSpinner.set_visible(false);
    statusLabel.remove_css_class('dim-label');
    statusLabel.add_css_class('error');
    statusLabel.set_label(message);
  };

  const clearStatus = (): void => {
    statusBox.set_visible(false);
    statusSpinner.stop();
    statusSpinner.set_visible(false);
    statusLabel.set_label('');
  };

  updateSaveSensitive();

  if (mode === 'edit' && existing) {
    apiKeyRow.set_sensitive(false);
    void secretStore
      .getPresetApiKey(existing.id, existing.provider)
      .then((key) => {
        if (closed) {
          return;
        }
        initialApiKey = key;
        apiKeyRow.set_text(key);
      })
      .finally(() => {
        loadingApiKey = false;
        if (!closed) {
          apiKeyRow.set_sensitive(true);
          updateSaveSensitive();
        }
      });
  }

  nameRow.connect('changed', () => {
    updateSaveSensitive();
  });

  providerRow.connect('notify::selected', () => {
    const provider = getSelectedProvider();
    const currentUrl = baseUrlRow.get_text().trim();
    if (currentUrl.length === 0 || DEFAULT_BASE_URL_SET.has(currentUrl)) {
      baseUrlRow.set_text(DEFAULT_BASE_URLS[provider]);
    }
  });

  browseModelsBtn.connect('clicked', () => {
    const provider = getSelectedProvider();
    openModelPickerDialog({
      anchor: modelRow,
      config: {
        provider,
        baseUrl: baseUrlRow.get_text().trim() || DEFAULT_BASE_URLS[provider],
        apiKey: apiKeyRow.get_text().trim(),
        timeoutSec,
      },
      currentModel: modelRow.get_text(),
      postProcessor,
      cache: modelCache,
      wrapCancellable,
      onSelect: (modelId) => {
        modelRow.set_text(modelId);
      },
    });
  });

  saveBtn.connect('clicked', () => {
    if (testing || loadingApiKey) {
      return;
    }
    const name = nameRow.get_text().trim();
    if (name.length === 0) {
      return;
    }
    const provider = getSelectedProvider();
    const baseUrl = baseUrlRow.get_text().trim() || DEFAULT_BASE_URLS[provider];
    const apiKey = apiKeyRow.get_text().trim();
    const model = modelRow.get_text().trim();
    const thinkingLevel = getSelectedThinking();

    const result: ProviderDialogResult = {
      name,
      provider,
      baseUrl,
      apiKey,
      model,
      thinkingLevel,
    };

    if (
      mode === 'edit' &&
      existing &&
      provider === existing.provider &&
      baseUrl === (existing.baseUrl.trim() || DEFAULT_BASE_URLS[existing.provider]) &&
      apiKey === initialApiKey.trim() &&
      model === existing.model.trim() &&
      thinkingLevel === existing.thinkingLevel
    ) {
      onSave(result);
      dialog.close();
      return;
    }

    testCancellable?.cancel();
    const cancellable = new Gio.Cancellable();
    testCancellable = cancellable;
    setTestingUi(true);

    const config: PostProcessConfig = {
      provider,
      baseUrl,
      apiKey,
      model,
      thinkingLevel,
      systemPrompt: '',
      timeoutSec,
    };

    void postProcessor
      .testConnection(config, wrapCancellable(cancellable))
      .then((testResult) => {
        if (closed || cancellable.is_cancelled()) {
          return;
        }
        if (testResult.ok) {
          onSave(result);
          dialog.close();
        } else {
          setTestingUi(false);
          showError(testResult.error ?? 'Connection test failed');
        }
      })
      .finally(() => {
        if (testCancellable === cancellable) {
          testCancellable = null;
        }
      });
  });

  cancelBtn.connect('clicked', () => {
    if (testing) {
      testCancellable?.cancel();
      testCancellable = null;
      setTestingUi(false);
      clearStatus();
      return;
    }
    dialog.close();
  });

  const disposeDialog = (): void => {
    closed = true;
    testCancellable?.cancel();
    testCancellable = null;
  };

  const unregisterCleanup = registerDialogCleanup?.(disposeDialog);

  dialog.connect('closed', () => {
    disposeDialog();
    unregisterCleanup?.();
  });

  dialog.present(anchor);
  nameRow.grab_focus();
}
