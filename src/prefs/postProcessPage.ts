import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import type { PostProcessProvider, PromptPreset, ProviderPreset } from '../core/types.js';
import { SETTINGS_GROUPS } from '../core/settingsKeys.js';
import { createGroupResetButton } from './resetHelpers.js';
import {
  addCustomPreset,
  addProviderPreset,
  buildComposedInstructions,
  DEFAULT_BASE_URLS,
  deleteCustomPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  isPresetTranslationLanguage,
  mergePromptPresets,
  movePromptPreset,
  moveProviderPreset,
  PostProcessError,
  resolveActivePromptPreset,
  resolveActiveProviderPreset,
  resolveActiveSystemPrompt,
  resolveTranslationLanguage,
  TRANSLATION_LANGUAGES,
  updatePromptPreset,
  updateProviderPreset,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessor,
} from '../postprocess/index.js';
import type { SecretStore } from '../postprocess/secrets.js';
import { openPromptDialog } from './promptDialog.js';
import { openProviderDialog } from './providerDialog.js';

const PROVIDER_LABELS: Readonly<Record<PostProcessProvider, string>> = {
  openai: 'OpenAI-Compatible',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic',
};

interface ProviderRowTestState {
  statusLabel: string | null;
  statusTooltip: string | null;
  statusCssClass: 'dim-label' | 'success' | 'error' | null;
  testing: boolean;
  cancellable: Gio.Cancellable | null;
}

interface ProviderRowWidgets {
  row: Adw.ActionRow;
  spinner: Gtk.Spinner;
  statusBadge: Gtk.Label;
  testAction: Gio.SimpleAction;
  preset: ProviderPreset;
}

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

function formatProviderSubtitle(preset: ProviderPreset): string {
  const providerLabel = PROVIDER_LABELS[preset.provider] ?? preset.provider;
  const modelLabel = preset.model.trim() || 'No model';
  return `${providerLabel} · ${modelLabel}`;
}

function formatPromptPreview(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : 'Empty prompt';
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

export async function readActivePostProcessConfig(
  settings: Gio.Settings,
  secretStore: SecretStore,
): Promise<PostProcessConfig> {
  const activeProvider = resolveActiveProviderPreset(
    settings.get_string('postprocess-provider-presets-json'),
    settings.get_string('postprocess-provider-preset-id'),
  );
  if (!activeProvider) {
    throw new PostProcessError('No LLM provider configured', { code: 'invalid_config' });
  }

  const refineEnabled = settings.get_boolean('postprocess-enabled');
  const translateEnabled = settings.get_boolean('postprocess-translate-enabled');
  const targetLanguage = resolveTranslationLanguage(
    settings.get_string('postprocess-translate-language'),
  );
  // Manual History post-processing falls back to Refining if both toggles are off.
  const effectiveRefine = refineEnabled || !translateEnabled;

  let refinePrompt = '';
  let promptPresetName: string | undefined;
  if (effectiveRefine) {
    const activePrompt = resolveActivePromptPreset(
      settings.get_string('postprocess-prompts-json'),
      settings.get_string('postprocess-prompt-id'),
    );
    if (!activePrompt) {
      throw new PostProcessError('No prompt configured', { code: 'invalid_config' });
    }
    refinePrompt = activePrompt.prompt;
    promptPresetName = activePrompt.name;
  }

  const apiKey = await secretStore.getPresetApiKey(activeProvider.id, activeProvider.provider);
  const systemPrompt = buildComposedInstructions({
    refineEnabled: effectiveRefine,
    refinePrompt,
    translateEnabled,
    targetLanguage,
  });

  return {
    provider: activeProvider.provider,
    baseUrl: activeProvider.baseUrl || DEFAULT_BASE_URLS[activeProvider.provider],
    apiKey,
    model: activeProvider.model,
    thinkingLevel: activeProvider.thinkingLevel,
    systemPrompt,
    timeoutSec: settings.get_int('postprocess-timeout-sec'),
    providerPresetName: activeProvider.name,
    ...(promptPresetName ? { promptPresetName } : {}),
    ...(translateEnabled ? { translatedTo: targetLanguage } : {}),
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
    icon_name: 'star-new-symbolic',
  });

  let disposed = false;
  let writingProviderSettings = false;
  let writingPromptSettings = false;

  const modelCache = new Map<string, ModelOption[]>();
  const providerTestStates = new Map<string, ProviderRowTestState>();
  const providerRowWidgets = new Map<string, ProviderRowWidgets>();
  const activeDialogCleanups = new Set<() => void>();

  const registerDialogCleanup = (fn: () => void): (() => void) => {
    activeDialogCleanups.add(fn);
    return () => {
      activeDialogCleanups.delete(fn);
    };
  };

  const cancelAllProviderTests = (): void => {
    for (const state of providerTestStates.values()) {
      state.cancellable?.cancel();
      state.cancellable = null;
      state.testing = false;
    }
  };

  registerCleanup(() => {
    disposed = true;
    for (const cleanup of activeDialogCleanups) {
      cleanup();
    }
    activeDialogCleanups.clear();
    cancelAllProviderTests();
  });

  // --- Refining & Translation Switches Group ---
  const enableGroup = new Adw.PreferencesGroup();
  const refineRow = new Adw.SwitchRow({
    title: 'Refining',
    subtitle: 'Clean up dictated text using the active prompt preset',
  });
  settings.bind('postprocess-enabled', refineRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  enableGroup.add(refineRow);

  const translateRow = new Adw.SwitchRow({
    title: 'Translation',
    subtitle: 'Translate dictated text into the selected language',
  });
  settings.bind(
    'postprocess-translate-enabled',
    translateRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  enableGroup.add(translateRow);

  const customLangIndex = TRANSLATION_LANGUAGES.length;
  const translateLangRow = new Adw.ComboRow({
    title: 'Translate To',
    enable_search: true,
    model: Gtk.StringList.new([...TRANSLATION_LANGUAGES, 'Custom…']),
  });
  enableGroup.add(translateLangRow);

  const customLangRow = new Adw.EntryRow({
    title: 'Custom Language',
    visible: false,
  });
  enableGroup.add(customLangRow);

  let syncingTranslateLang = false;
  let writingTranslateLang = false;
  const writeTranslateLang = (value: string): void => {
    if (settings.get_string('postprocess-translate-language') === value) {
      return;
    }
    writingTranslateLang = true;
    try {
      settings.set_string('postprocess-translate-language', value);
    } finally {
      writingTranslateLang = false;
    }
  };
  const syncTranslateLangFromSettings = (): void => {
    syncingTranslateLang = true;
    try {
      const current = resolveTranslationLanguage(
        settings.get_string('postprocess-translate-language'),
      );
      if (isPresetTranslationLanguage(current)) {
        const idx = TRANSLATION_LANGUAGES.indexOf(current);
        translateLangRow.set_selected(idx >= 0 ? idx : 0);
        customLangRow.set_visible(false);
      } else {
        translateLangRow.set_selected(customLangIndex);
        customLangRow.set_visible(true);
        if (customLangRow.get_text() !== current) {
          customLangRow.set_text(current);
        }
      }
    } finally {
      syncingTranslateLang = false;
    }
  };
  syncTranslateLangFromSettings();

  translateLangRow.connect('notify::selected', () => {
    if (syncingTranslateLang) {
      return;
    }
    const idx = translateLangRow.get_selected();
    if (idx === customLangIndex) {
      customLangRow.set_visible(true);
      const customText = customLangRow.get_text().trim();
      if (customText.length > 0) {
        writeTranslateLang(customText);
      }
      return;
    }
    customLangRow.set_visible(false);
    const chosen = TRANSLATION_LANGUAGES[idx];
    if (chosen) {
      writeTranslateLang(chosen);
    }
  });

  customLangRow.connect('changed', () => {
    if (syncingTranslateLang || translateLangRow.get_selected() !== customLangIndex) {
      return;
    }
    const trimmed = customLangRow.get_text().trim();
    if (trimmed.length > 0) {
      writeTranslateLang(trimmed);
    }
  });

  const unavailableRow = new Adw.ActionRow({
    title: 'Post-Processing Unavailable',
    activatable: false,
    visible: false,
  });
  unavailableRow.add_prefix(
    new Gtk.Image({
      icon_name: 'dialog-warning-symbolic',
      css_classes: ['warning'],
      valign: Gtk.Align.CENTER,
    }),
  );
  enableGroup.add(unavailableRow);
  page.add(enableGroup);

  const updateUnavailableBanner = (): void => {
    const hasProviders =
      ensureProviderPresets(settings.get_string('postprocess-provider-presets-json')).length > 0;
    const hasPrompts = loadPromptPresets(settings).length > 0;
    const refineEnabled = settings.get_boolean('postprocess-enabled');
    const needsPrompt = refineEnabled && !hasPrompts;

    if (hasProviders && !needsPrompt) {
      unavailableRow.set_visible(false);
      return;
    }
    unavailableRow.set_visible(true);
    if (!hasProviders && needsPrompt) {
      unavailableRow.set_subtitle('Add an LLM provider and a prompt to use refining.');
    } else if (!hasProviders) {
      unavailableRow.set_subtitle('Add an LLM provider to use refining or translation.');
    } else {
      unavailableRow.set_subtitle('Add a prompt to use refining.');
    }
  };

  // --- LLM Provider Group (no per-section Reset button) ---
  const providerGroup = new Adw.PreferencesGroup({
    title: 'LLM Provider',
  });

  const addProviderRow = new Adw.ButtonRow({
    title: 'Add Provider…',
    start_icon_name: 'list-add-symbolic',
  });
  let addProviderAttached = false;
  const providerDynamicRows: Adw.ActionRow[] = [];
  let providerRadioAnchor: Gtk.CheckButton | null = null;

  const withProviderWrite = (fn: () => void): void => {
    writingProviderSettings = true;
    try {
      fn();
    } finally {
      writingProviderSettings = false;
    }
  };

  const applyRowTestVisuals = (presetId: string): void => {
    const widgets = providerRowWidgets.get(presetId);
    if (!widgets) {
      return;
    }
    const state = providerTestStates.get(presetId);
    const testing = state?.testing ?? false;
    const statusLabel = state?.statusLabel ?? null;
    const statusTooltip = state?.statusTooltip ?? null;
    const statusCssClass = state?.statusCssClass ?? null;

    widgets.spinner.set_visible(testing);
    if (testing) {
      widgets.spinner.start();
    } else {
      widgets.spinner.stop();
    }

    widgets.statusBadge.remove_css_class('dim-label');
    widgets.statusBadge.remove_css_class('success');
    widgets.statusBadge.remove_css_class('error');
    if (statusLabel) {
      widgets.statusBadge.set_label(statusLabel);
      widgets.statusBadge.set_tooltip_text(statusTooltip);
      if (statusCssClass) {
        widgets.statusBadge.add_css_class(statusCssClass);
      }
      widgets.statusBadge.set_visible(true);
    } else {
      widgets.statusBadge.set_label('');
      widgets.statusBadge.set_tooltip_text(null);
      widgets.statusBadge.set_visible(false);
    }

    widgets.testAction.set_enabled(!testing);
  };

  const runInlineProviderTest = (preset: ProviderPreset): void => {
    const prev = providerTestStates.get(preset.id);
    prev?.cancellable?.cancel();

    const cancellable = new Gio.Cancellable();
    const state: ProviderRowTestState = {
      statusLabel: 'Testing…',
      statusTooltip: null,
      statusCssClass: 'dim-label',
      testing: true,
      cancellable,
    };
    providerTestStates.set(preset.id, state);
    applyRowTestVisuals(preset.id);

    void secretStore
      .getPresetApiKey(preset.id, preset.provider)
      .then((apiKey) => {
        if (disposed || cancellable.is_cancelled()) {
          return null;
        }
        const config: PostProcessConfig = {
          provider: preset.provider,
          baseUrl: preset.baseUrl || DEFAULT_BASE_URLS[preset.provider],
          apiKey,
          model: preset.model,
          thinkingLevel: preset.thinkingLevel,
          systemPrompt: '',
          timeoutSec: settings.get_int('postprocess-timeout-sec'),
        };
        return postProcessor.testConnection(config, wrapGioPostProcessCancellable(cancellable));
      })
      .then((result) => {
        if (!result || disposed || cancellable.is_cancelled()) {
          return;
        }
        if (providerTestStates.get(preset.id) !== state) {
          return;
        }
        state.testing = false;
        state.cancellable = null;
        if (result.ok) {
          state.statusLabel = `Connected (${result.latencyMs} ms)`;
          state.statusTooltip = null;
          state.statusCssClass = 'success';
        } else {
          state.statusLabel = 'Failed';
          state.statusTooltip = `Failed (${result.latencyMs} ms): ${result.error ?? 'Unknown error'}`;
          state.statusCssClass = 'error';
        }
        applyRowTestVisuals(preset.id);
      })
      .catch((err: unknown) => {
        if (disposed || cancellable.is_cancelled()) {
          return;
        }
        if (providerTestStates.get(preset.id) !== state) {
          return;
        }
        state.testing = false;
        state.cancellable = null;
        state.statusLabel = 'Failed';
        state.statusTooltip = `Failed: ${err instanceof Error ? err.message : String(err)}`;
        state.statusCssClass = 'error';
        applyRowTestVisuals(preset.id);
      });
  };

  let rebuildingProviders = false;
  const rebuildProviderList = (): void => {
    rebuildingProviders = true;
    try {
      for (const row of providerDynamicRows) {
        providerGroup.remove(row);
      }
      providerDynamicRows.length = 0;
      providerRowWidgets.clear();

      if (addProviderAttached) {
        providerGroup.remove(addProviderRow);
        addProviderAttached = false;
      }

      const rawJson = settings.get_string('postprocess-provider-presets-json');
      const presets = ensureProviderPresets(rawJson);
      const active = resolveActiveProviderPreset(
        rawJson,
        settings.get_string('postprocess-provider-preset-id'),
      );
      const activeId = active?.id ?? '';

      // Prune stale test states for deleted presets.
      const validIds = new Set(presets.map((p) => p.id));
      for (const [id, state] of providerTestStates.entries()) {
        if (!validIds.has(id)) {
          state.cancellable?.cancel();
          providerTestStates.delete(id);
        }
      }

      // Use a hidden anchor CheckButton so even a single item renders as a
      // non-uncheckable radio button rather than a toggleable checkbox.
      providerRadioAnchor = new Gtk.CheckButton();

      presets.forEach((preset, index) => {
        const state = providerTestStates.get(preset.id);
        const row = new Adw.ActionRow({
          use_markup: false,
          activatable: true,
        });
        row.set_title(preset.name);
        row.set_subtitle(formatProviderSubtitle(preset));

        const radio = new Gtk.CheckButton({
          active: preset.id === activeId,
          valign: Gtk.Align.CENTER,
        });
        radio.set_group(providerRadioAnchor);
        radio.connect('toggled', () => {
          if (rebuildingProviders || !radio.get_active()) {
            return;
          }
          withProviderWrite(() => {
            if (settings.get_string('postprocess-provider-preset-id') !== preset.id) {
              settings.set_string('postprocess-provider-preset-id', preset.id);
            }
            mirrorProviderPresetToLegacyKeys(settings, preset);
          });
        });

        row.add_prefix(radio);
        row.set_activatable_widget(radio);

        const spinner = new Gtk.Spinner({
          valign: Gtk.Align.CENTER,
          visible: state?.testing ?? false,
        });
        if (state?.testing) {
          spinner.start();
        }
        row.add_suffix(spinner);

        const statusBadge = new Gtk.Label({
          label: state?.statusLabel ?? '',
          tooltip_text: state?.statusTooltip ?? null,
          valign: Gtk.Align.CENTER,
          visible: Boolean(state?.statusLabel),
          css_classes: state?.statusCssClass ? ['caption', state.statusCssClass] : ['caption'],
        });
        row.add_suffix(statusBadge);

        const actionGroup = new Gio.SimpleActionGroup();

        const editAction = new Gio.SimpleAction({ name: 'edit' });
        editAction.connect('activate', () => {
          openProviderDialog({
            anchor: row,
            mode: 'edit',
            existing: preset,
            timeoutSec: settings.get_int('postprocess-timeout-sec'),
            secretStore,
            postProcessor,
            modelCache,
            wrapCancellable: wrapGioPostProcessCancellable,
            registerDialogCleanup,
            onSave: (result) => {
              if (disposed) {
                return;
              }
              const prevState = providerTestStates.get(preset.id);
              prevState?.cancellable?.cancel();
              providerTestStates.delete(preset.id);

              const nextJson = updateProviderPreset(
                settings.get_string('postprocess-provider-presets-json'),
                preset.id,
                {
                  name: result.name,
                  provider: result.provider,
                  baseUrl: result.baseUrl,
                  model: result.model,
                  thinkingLevel: result.thinkingLevel,
                },
              );
              void secretStore.setPresetApiKey(preset.id, result.apiKey, result.provider);
              withProviderWrite(() => {
                settings.set_string('postprocess-provider-presets-json', nextJson);
                if (settings.get_string('postprocess-provider-preset-id') === preset.id) {
                  const updated = resolveActiveProviderPreset(nextJson, preset.id);
                  if (updated) {
                    mirrorProviderPresetToLegacyKeys(settings, updated);
                  }
                }
              });
              rebuildProviderList();
            },
          });
        });
        actionGroup.add_action(editAction);

        const testAction = new Gio.SimpleAction({ name: 'test' });
        testAction.set_enabled(!(state?.testing ?? false));
        testAction.connect('activate', () => {
          runInlineProviderTest(preset);
        });
        actionGroup.add_action(testAction);

        const moveUpAction = new Gio.SimpleAction({ name: 'move-up' });
        moveUpAction.set_enabled(index > 0);
        moveUpAction.connect('activate', () => {
          const nextJson = moveProviderPreset(
            settings.get_string('postprocess-provider-presets-json'),
            preset.id,
            'up',
          );
          withProviderWrite(() => {
            settings.set_string('postprocess-provider-presets-json', nextJson);
          });
          rebuildProviderList();
        });
        actionGroup.add_action(moveUpAction);

        const moveDownAction = new Gio.SimpleAction({ name: 'move-down' });
        moveDownAction.set_enabled(index < presets.length - 1);
        moveDownAction.connect('activate', () => {
          const nextJson = moveProviderPreset(
            settings.get_string('postprocess-provider-presets-json'),
            preset.id,
            'down',
          );
          withProviderWrite(() => {
            settings.set_string('postprocess-provider-presets-json', nextJson);
          });
          rebuildProviderList();
        });
        actionGroup.add_action(moveDownAction);

        const removeAction = new Gio.SimpleAction({ name: 'remove' });
        removeAction.connect('activate', () => {
          const prevState = providerTestStates.get(preset.id);
          prevState?.cancellable?.cancel();
          providerTestStates.delete(preset.id);

          const { nextJson, nextActiveId } = deleteProviderPreset(
            settings.get_string('postprocess-provider-presets-json'),
            preset.id,
            settings.get_string('postprocess-provider-preset-id'),
          );
          void secretStore.deletePresetApiKey(preset.id);
          withProviderWrite(() => {
            settings.set_string('postprocess-provider-presets-json', nextJson);
            settings.set_string('postprocess-provider-preset-id', nextActiveId);
            const nextActive = resolveActiveProviderPreset(nextJson, nextActiveId);
            if (nextActive) {
              mirrorProviderPresetToLegacyKeys(settings, nextActive);
            }
          });
          rebuildProviderList();
        });
        actionGroup.add_action(removeAction);

        row.insert_action_group('row', actionGroup);

        const menu = new Gio.Menu();
        menu.append('Edit…', 'row.edit');
        menu.append('Test Connection', 'row.test');

        const reorderSection = new Gio.Menu();
        reorderSection.append('Move Up', 'row.move-up');
        reorderSection.append('Move Down', 'row.move-down');
        menu.append_section(null, reorderSection);

        const removeSection = new Gio.Menu();
        removeSection.append('Remove', 'row.remove');
        menu.append_section(null, removeSection);

        const menuBtn = new Gtk.MenuButton({
          icon_name: 'view-more-symbolic',
          tooltip_text: 'Provider actions',
          valign: Gtk.Align.CENTER,
          css_classes: ['flat'],
          menu_model: menu,
        });
        row.add_suffix(menuBtn);

        providerRowWidgets.set(preset.id, { row, spinner, statusBadge, testAction, preset });
        providerDynamicRows.push(row);
        providerGroup.add(row);
      });

      providerGroup.add(addProviderRow);
      addProviderAttached = true;
      updateUnavailableBanner();
    } finally {
      rebuildingProviders = false;
    }
  };

  addProviderRow.connect('activated', () => {
    openProviderDialog({
      anchor: addProviderRow,
      mode: 'add',
      timeoutSec: settings.get_int('postprocess-timeout-sec'),
      secretStore,
      postProcessor,
      modelCache,
      wrapCancellable: wrapGioPostProcessCancellable,
      registerDialogCleanup,
      onSave: (result) => {
        if (disposed) {
          return;
        }
        const { nextJson, created } = addProviderPreset(
          settings.get_string('postprocess-provider-presets-json'),
          result.name,
          {
            provider: result.provider,
            baseUrl: result.baseUrl,
            model: result.model,
            thinkingLevel: result.thinkingLevel,
          },
        );
        void secretStore.setPresetApiKey(created.id, result.apiKey, created.provider);
        withProviderWrite(() => {
          settings.set_string('postprocess-provider-presets-json', nextJson);
          settings.set_string('postprocess-provider-preset-id', created.id);
          mirrorProviderPresetToLegacyKeys(settings, created);
        });
        rebuildProviderList();
      },
    });
  });

  page.add(providerGroup);

  // --- Prompt Group ---
  const promptGroup = new Adw.PreferencesGroup({
    title: 'Prompt',
  });
  promptGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.postprocessPrompt,
      {
        tooltip: 'Reset prompt presets to defaults',
        confirm: {
          heading: 'Reset Prompt Presets?',
          body: 'This will restore the starter prompt examples and remove custom prompts.',
          confirmLabel: 'Reset Prompts',
        },
      },
      registerCleanup,
    ),
  );

  const addPromptRow = new Adw.ButtonRow({
    title: 'Add Prompt…',
    start_icon_name: 'list-add-symbolic',
  });
  let addPromptAttached = false;
  const promptDynamicRows: Adw.ActionRow[] = [];
  let promptRadioAnchor: Gtk.CheckButton | null = null;

  const withPromptWrite = (fn: () => void): void => {
    writingPromptSettings = true;
    try {
      fn();
    } finally {
      writingPromptSettings = false;
    }
  };

  let rebuildingPrompts = false;
  const rebuildPromptList = (): void => {
    rebuildingPrompts = true;
    try {
      for (const row of promptDynamicRows) {
        promptGroup.remove(row);
      }
      promptDynamicRows.length = 0;

      if (addPromptAttached) {
        promptGroup.remove(addPromptRow);
        addPromptAttached = false;
      }

      const rawJson = settings.get_string('postprocess-prompts-json');
      const presets = mergePromptPresets(rawJson);
      const active = resolveActivePromptPreset(
        rawJson,
        settings.get_string('postprocess-prompt-id'),
      );
      const activeId = active?.id ?? '';

      // Use a hidden anchor CheckButton so even a single item renders as a
      // non-uncheckable radio button rather than a toggleable checkbox.
      promptRadioAnchor = new Gtk.CheckButton();

      presets.forEach((preset, index) => {
        const row = new Adw.ActionRow({
          use_markup: false,
          activatable: true,
          subtitle_lines: 1,
        });
        row.set_title(preset.name);
        row.set_subtitle(formatPromptPreview(preset.prompt));

        const radio = new Gtk.CheckButton({
          active: preset.id === activeId,
          valign: Gtk.Align.CENTER,
        });
        radio.set_group(promptRadioAnchor);
        radio.connect('toggled', () => {
          if (rebuildingPrompts || !radio.get_active()) {
            return;
          }
          withPromptWrite(() => {
            if (settings.get_string('postprocess-prompt-id') !== preset.id) {
              settings.set_string('postprocess-prompt-id', preset.id);
            }
          });
        });

        row.add_prefix(radio);
        row.set_activatable_widget(radio);

        const actionGroup = new Gio.SimpleActionGroup();

        const editAction = new Gio.SimpleAction({ name: 'edit' });
        editAction.connect('activate', () => {
          openPromptDialog({
            anchor: row,
            mode: 'edit',
            existing: preset,
            onSave: (result) => {
              const nextJson = updatePromptPreset(
                settings.get_string('postprocess-prompts-json'),
                preset.id,
                {
                  name: result.name,
                  prompt: result.prompt,
                },
              );
              withPromptWrite(() => {
                settings.set_string('postprocess-prompts-json', nextJson);
              });
              rebuildPromptList();
            },
          });
        });
        actionGroup.add_action(editAction);

        const moveUpAction = new Gio.SimpleAction({ name: 'move-up' });
        moveUpAction.set_enabled(index > 0);
        moveUpAction.connect('activate', () => {
          const nextJson = movePromptPreset(
            settings.get_string('postprocess-prompts-json'),
            preset.id,
            'up',
          );
          withPromptWrite(() => {
            settings.set_string('postprocess-prompts-json', nextJson);
          });
          rebuildPromptList();
        });
        actionGroup.add_action(moveUpAction);

        const moveDownAction = new Gio.SimpleAction({ name: 'move-down' });
        moveDownAction.set_enabled(index < presets.length - 1);
        moveDownAction.connect('activate', () => {
          const nextJson = movePromptPreset(
            settings.get_string('postprocess-prompts-json'),
            preset.id,
            'down',
          );
          withPromptWrite(() => {
            settings.set_string('postprocess-prompts-json', nextJson);
          });
          rebuildPromptList();
        });
        actionGroup.add_action(moveDownAction);

        const removeAction = new Gio.SimpleAction({ name: 'remove' });
        removeAction.connect('activate', () => {
          const { nextJson, nextActiveId } = deleteCustomPreset(
            settings.get_string('postprocess-prompts-json'),
            preset.id,
            settings.get_string('postprocess-prompt-id'),
          );
          withPromptWrite(() => {
            settings.set_string('postprocess-prompts-json', nextJson);
            settings.set_string('postprocess-prompt-id', nextActiveId);
          });
          rebuildPromptList();
        });
        actionGroup.add_action(removeAction);

        row.insert_action_group('row', actionGroup);

        const menu = new Gio.Menu();
        menu.append('Edit…', 'row.edit');

        const reorderSection = new Gio.Menu();
        reorderSection.append('Move Up', 'row.move-up');
        reorderSection.append('Move Down', 'row.move-down');
        menu.append_section(null, reorderSection);

        const removeSection = new Gio.Menu();
        removeSection.append('Remove', 'row.remove');
        menu.append_section(null, removeSection);

        const menuBtn = new Gtk.MenuButton({
          icon_name: 'view-more-symbolic',
          tooltip_text: 'Prompt actions',
          valign: Gtk.Align.CENTER,
          css_classes: ['flat'],
          menu_model: menu,
        });
        row.add_suffix(menuBtn);

        promptDynamicRows.push(row);
        promptGroup.add(row);
      });

      promptGroup.add(addPromptRow);
      addPromptAttached = true;
      updateUnavailableBanner();
    } finally {
      rebuildingPrompts = false;
    }
  };

  addPromptRow.connect('activated', () => {
    openPromptDialog({
      anchor: addPromptRow,
      mode: 'add',
      onSave: (result) => {
        const { nextJson, created } = addCustomPreset(
          settings.get_string('postprocess-prompts-json'),
          result.name,
          result.prompt,
        );
        withPromptWrite(() => {
          settings.set_string('postprocess-prompts-json', nextJson);
          settings.set_string('postprocess-prompt-id', created.id);
        });
        rebuildPromptList();
      },
    });
  });

  page.add(promptGroup);

  // Initial render
  rebuildProviderList();
  rebuildPromptList();

  // External GSettings sync
  const externalSignalIds = [
    settings.connect('changed::postprocess-provider-presets-json', () => {
      if (!writingProviderSettings) {
        rebuildProviderList();
      }
    }),
    settings.connect('changed::postprocess-provider-preset-id', () => {
      if (!writingProviderSettings) {
        rebuildProviderList();
      }
    }),
    settings.connect('changed::postprocess-prompts-json', () => {
      if (!writingPromptSettings) {
        rebuildPromptList();
      }
    }),
    settings.connect('changed::postprocess-prompt-id', () => {
      if (!writingPromptSettings) {
        rebuildPromptList();
      }
    }),
    settings.connect('changed::postprocess-enabled', () => {
      updateUnavailableBanner();
    }),
    settings.connect('changed::postprocess-translate-language', () => {
      if (!writingTranslateLang && !syncingTranslateLang) {
        syncTranslateLangFromSettings();
      }
    }),
  ];
  registerCleanup(() => {
    for (const id of externalSignalIds) {
      settings.disconnect(id);
    }
  });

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

  page.add(reliabilityGroup);

  return page;
}
