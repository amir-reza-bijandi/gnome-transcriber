import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { ModelDownloader } from './core/downloader.js';
import { formatOsdErrorMessage } from './core/errorMessage.js';
import { createGjsModelDownloader, getDefaultModelsDir } from './core/gjsDownloaderAdapter.js';
import { createGjsHistoryStore } from './core/gjsHistoryAdapter.js';
import type { HistoryStore } from './core/history.js';
import {
  SessionController,
  type SessionHistoryStore,
  type SessionSettings,
  type SettingsReader,
} from './core/stateMachine.js';
import type {
  HistoryEntry,
  LanguageMode,
  PillPosition,
  PillVisualizerStyle,
  SessionState,
} from './core/types.js';
import { WorkerClient } from './core/workerClient.js';
import { HotkeyManager } from './platform/hotkeys.js';
import { WaylandOutputSink } from './platform/output.js';
import { GjsHttpClient } from './postprocess/gjsHttpClient.js';
import {
  buildComposedInstructions,
  cyclePromptPreset,
  cycleProviderPreset,
  DEFAULT_BASE_URLS,
  PostProcessError,
  PostProcessor,
  resolveActivePromptPreset,
  resolveActiveProviderPreset,
  resolveTranslationLanguage,
  type PostProcessConfig,
} from './postprocess/index.js';
import { SecretStore } from './postprocess/secrets.js';
import { PanelIndicator, type PanelIndicatorInstance } from './ui/panelIndicator.js';
import { FloatingPill } from './ui/pill.js';
import { normalizePillVisualizerStyle } from './ui/visualizerEngine.js';

const MAX_HELPER_THREADS = 4;

export default class TranscriberExtension extends Extension {
  private settings: Gio.Settings | null = null;
  private historyStore: HistoryStore | null = null;
  private downloader: ModelDownloader | null = null;
  private secretStore: SecretStore | null = null;
  private postProcessor: PostProcessor | null = null;
  private workerClient: WorkerClient | null = null;
  private outputSink: WaylandOutputSink | null = null;
  private pill: FloatingPill | null = null;
  private panelIndicator: PanelIndicatorInstance | null = null;
  private sessionController: SessionController | null = null;
  private hotkeyManager: HotkeyManager | null = null;

  private settingsSignalIds: number[] = [];
  private controllerUnsubs: Array<() => void> = [];

  override enable(): void {
    const settings = this.getSettings();
    this.settings = settings;

    this.historyStore = createGjsHistoryStore({
      maxEntries: settings.get_int('history-max-entries'),
    });
    this.downloader = createGjsModelDownloader();
    this.secretStore = new SecretStore(settings);
    this.postProcessor = new PostProcessor(new GjsHttpClient());

    const helperPath = this.getHelperPath();
    this.workerClient = new WorkerClient({ helperPath });
    this.outputSink = new WaylandOutputSink({ settings });
    this.pill = new FloatingPill({
      position: this.readPillPosition(),
      visualizerStyle: this.readPillVisualizerStyle(),
      visualizerSensitivity: settings.get_int('pill-visualizer-sensitivity'),
      livePreviewEnabled: settings.get_boolean('live-preview-enabled'),
      livePreviewMaxLines: settings.get_int('live-preview-max-lines'),
      onCancel: () => {
        this.sessionController?.cancel();
      },
    });

    const historyAdapter: SessionHistoryStore = {
      add: (entry) => {
        const store = this.historyStore!;
        // Reload from disk before mutating so changes made in prefs.ts are preserved.
        store.load();
        const created = store.add(entry);
        this.panelIndicator?.setHistory(store.search(''));
        return created;
      },
      update: (id, patch) => {
        const store = this.historyStore!;
        store.load();
        const updated = store.update(id, patch);
        this.panelIndicator?.setHistory(store.search(''));
        return updated;
      },
      search: (query) => {
        const store = this.historyStore!;
        store.load();
        return store.search(query);
      },
    };

    const settingsReader: SettingsReader = {
      getSessionSettings: (): SessionSettings => this.readSessionSettings(),
      getPostProcessConfig: (): Promise<PostProcessConfig> => this.readPostProcessConfig(),
    };

    this.sessionController = new SessionController({
      worker: this.workerClient,
      history: historyAdapter,
      outputSink: this.outputSink,
      settingsReader,
      postProcessor: this.postProcessor,
    });

    this.hotkeyManager = new HotkeyManager({
      settings,
      getState: () => this.sessionController?.getState() ?? 'IDLE',
      onStartRecording: () => {
        this.sessionController?.startRecording();
      },
      onStopRecording: () => {
        this.sessionController?.stopRecording();
      },
      onCancel: () => {
        this.sessionController?.cancel();
      },
      onTogglePostProcess: () => {
        this.togglePostProcess();
      },
      onToggleTranslate: () => {
        this.toggleTranslate();
      },
      onCyclePreset: () => {
        this.cyclePostProcessPreset();
      },
      onCycleProviderPreset: () => {
        this.cycleProviderPreset();
      },
    });

    this.controllerUnsubs.push(
      this.sessionController.onStateChange((state) => {
        this.handleStateChange(state);
      }),
      this.sessionController.onLevels((bars) => {
        this.pill?.setLevels(bars);
      }),
      this.sessionController.onPartialText((partial) => {
        this.pill?.setLiveText(partial.committed, partial.draft);
      }),
      this.sessionController.onError((message, code) => {
        this.showOsd('dialog-error-symbolic', formatOsdErrorMessage(message));
        if (
          code === 'no_language_pack' ||
          code === 'pack_not_installed' ||
          code === 'vad_not_installed'
        ) {
          Main.notify('Transcriber', message);
        }
      }),
    );

    this.hotkeyManager.enable();
    this.syncPanelIndicator();
    this.connectSettingsSignals(settings);
    this.sendLoadModels();
  }

  override disable(): void {
    if (this.settings) {
      for (const id of this.settingsSignalIds) {
        this.settings.disconnect(id);
      }
    }
    this.settingsSignalIds = [];

    for (const unsub of this.controllerUnsubs) {
      unsub();
    }
    this.controllerUnsubs = [];

    this.hotkeyManager?.destroy();
    this.hotkeyManager = null;

    this.sessionController?.destroy();
    this.sessionController = null;

    this.panelIndicator?.destroy();
    this.panelIndicator = null;

    this.pill?.destroy();
    this.pill = null;

    this.outputSink?.destroy();
    this.outputSink = null;

    this.workerClient?.destroy();
    this.workerClient = null;

    this.postProcessor = null;
    this.secretStore = null;
    this.downloader = null;
    this.historyStore = null;
    this.settings = null;
  }

  private getHelperPath(): string {
    return GLib.build_filenamev([this.path, 'bin', 'transcriber-helper']);
  }

  private handleStateChange(state: SessionState): void {
    this.hotkeyManager?.onSessionStateChanged(state);
    this.panelIndicator?.setState(state);
    this.pill?.setState(state);
  }

  private connectSettingsSignals(settings: Gio.Settings): void {
    this.settingsSignalIds.push(
      settings.connect('changed::pill-position', () => {
        this.pill?.setPosition(this.readPillPosition());
      }),
      settings.connect('changed::pill-visualizer-style', () => {
        this.pill?.setVisualizerStyle(this.readPillVisualizerStyle());
      }),
      settings.connect('changed::pill-visualizer-sensitivity', () => {
        this.pill?.setVisualizerSensitivity(settings.get_int('pill-visualizer-sensitivity'));
      }),
      settings.connect('changed::live-preview-enabled', () => {
        this.pill?.setLivePreviewEnabled(settings.get_boolean('live-preview-enabled'));
      }),
      settings.connect('changed::live-preview-max-lines', () => {
        this.pill?.setLivePreviewMaxLines(settings.get_int('live-preview-max-lines'));
      }),
      settings.connect('changed::panel-indicator-enabled', () => {
        this.syncPanelIndicator();
      }),
      settings.connect('changed::panel-indicator-box', () => {
        this.repositionPanelIndicator();
      }),
      settings.connect('changed::panel-indicator-offset', () => {
        this.repositionPanelIndicator();
      }),
      settings.connect('changed::active-language-pack', () => {
        this.sendLoadModels();
      }),
      settings.connect('changed::language-mode', () => {
        this.sendLoadModels();
      }),
      settings.connect('changed::history-max-entries', () => {
        this.historyStore = createGjsHistoryStore({
          maxEntries: settings.get_int('history-max-entries'),
        });
      }),
    );
  }

  private syncPanelIndicator(): void {
    if (!this.settings) {
      return;
    }

    const enabled = this.settings.get_boolean('panel-indicator-enabled');
    if (enabled && !this.panelIndicator) {
      const indicator = new PanelIndicator({
        settings: this.settings,
        onStartRecording: () => {
          this.sessionController?.startRecording(false);
        },
        onStopRecording: () => {
          this.sessionController?.stopRecording();
        },
        onCancel: () => {
          this.sessionController?.cancel();
        },
        onOpenPreferences: () => {
          this.openPreferences();
        },
        getInstalledPacks: () => this.getInstalledPacks(),
        getRecentHistory: () => this.getRecentHistory(),
        onCopyHistoryEntry: () => {
          this.showOsd('edit-copy-symbolic', 'Copied to clipboard');
        },
      });
      const rawBox = this.settings.get_string('panel-indicator-box');
      const box = rawBox === 'left' || rawBox === 'center' ? rawBox : 'right';
      const offset = Math.max(0, this.settings.get_int('panel-indicator-offset'));
      Main.panel.addToStatusArea(this.uuid, indicator, offset, box);
      indicator.setState(this.sessionController?.getState() ?? 'IDLE');
      this.panelIndicator = indicator;
    } else if (!enabled && this.panelIndicator) {
      this.panelIndicator.destroy();
      this.panelIndicator = null;
    }
  }

  private repositionPanelIndicator(): void {
    if (this.panelIndicator) {
      this.panelIndicator.destroy();
      this.panelIndicator = null;
    }
    this.syncPanelIndicator();
  }

  private showOsd(iconName: string, label: string): void {
    const icon = Gio.ThemedIcon.new(iconName);
    const osd = Main.osdWindowManager as {
      showOne?: (monitorIndex: number, icon: Gio.Icon, label: string) => void;
      showAll?: (icon: Gio.Icon, label: string) => void;
    };
    if (typeof osd?.showOne === 'function') {
      osd.showOne(Main.layoutManager.focusIndex, icon, label);
    } else if (typeof osd?.showAll === 'function') {
      osd.showAll(icon, label);
    }
  }

  private togglePostProcess(): void {
    if (!this.settings) {
      return;
    }
    const nextEnabled = !this.settings.get_boolean('postprocess-enabled');
    this.settings.set_boolean('postprocess-enabled', nextEnabled);
    this.showOsd(
      nextEnabled ? 'star-new-symbolic' : 'action-unavailable-symbolic',
      nextEnabled ? 'Refining: On' : 'Refining: Off',
    );
  }

  private toggleTranslate(): void {
    if (!this.settings) {
      return;
    }
    const nextEnabled = !this.settings.get_boolean('postprocess-translate-enabled');
    this.settings.set_boolean('postprocess-translate-enabled', nextEnabled);
    const targetLanguage = resolveTranslationLanguage(
      this.settings.get_string('postprocess-translate-language'),
    );
    this.showOsd(
      nextEnabled ? 'preferences-desktop-locale-symbolic' : 'action-unavailable-symbolic',
      nextEnabled ? `Translation (${targetLanguage}): On` : 'Translation: Off',
    );
  }

  private cyclePostProcessPreset(): void {
    if (!this.settings) {
      return;
    }
    const rawJson = this.settings.get_string('postprocess-prompts-json');
    const currentId = this.settings.get_string('postprocess-prompt-id');
    const nextPreset = cyclePromptPreset(rawJson, currentId);
    if (!nextPreset) {
      this.showOsd('document-edit-symbolic', 'No prompt configured');
      return;
    }
    this.settings.set_string('postprocess-prompt-id', nextPreset.id);
    this.showOsd('document-edit-symbolic', `Preset: ${nextPreset.name}`);
  }

  private cycleProviderPreset(): void {
    if (!this.settings) {
      return;
    }
    const rawJson = this.settings.get_string('postprocess-provider-presets-json');
    const currentId = this.settings.get_string('postprocess-provider-preset-id');
    const nextPreset = cycleProviderPreset(rawJson, currentId);
    if (!nextPreset) {
      this.showOsd('dialog-warning-symbolic', 'No LLM provider configured');
      return;
    }

    this.settings.set_string('postprocess-provider-preset-id', nextPreset.id);
    this.settings.set_string('postprocess-provider', nextPreset.provider);
    this.settings.set_string('postprocess-base-url', nextPreset.baseUrl);
    this.settings.set_string('postprocess-model', nextPreset.model);
    this.settings.set_string('postprocess-thinking-level', nextPreset.thinkingLevel);

    this.showOsd('network-server-symbolic', `Provider: ${nextPreset.name}`);
  }

  private sendLoadModels(): void {
    if (!this.settings || !this.workerClient) {
      return;
    }

    const helperPath = this.getHelperPath();
    if (!Gio.File.new_for_path(helperPath).query_exists(null)) {
      console.warn(`[transcriber] Helper binary not found at ${helperPath}`);
      return;
    }

    const configuredPack = this.settings.get_string('active-language-pack');
    const isActivePackReady =
      Boolean(this.downloader?.isVadInstalled()) &&
      this.getInstalledPacks().includes(configuredPack);
    const activePack = isActivePackReady ? configuredPack : '';
    const languageMode = this.readLanguageMode();
    const threads = Math.max(1, Math.min(MAX_HELPER_THREADS, GLib.get_num_processors()));

    try {
      this.workerClient.send({
        type: 'load_models',
        models_dir: getDefaultModelsDir(),
        active_pack: activePack,
        enable_lid: languageMode === 'auto',
        threads,
      });
    } catch (err) {
      console.error(`[transcriber] Failed to send load_models command: ${String(err)}`);
    }
  }

  private getInstalledPacks(): string[] {
    return this.downloader?.getInstalledPacks() ?? [];
  }

  private getRecentHistory(): HistoryEntry[] {
    if (!this.historyStore) {
      return [];
    }
    return this.historyStore.load();
  }

  private readLanguageMode(): LanguageMode {
    return this.settings?.get_string('language-mode') === 'auto' ? 'auto' : 'pinned';
  }

  private readPillPosition(): PillPosition {
    const raw = this.settings?.get_string('pill-position');
    if (raw === 'bottom' || raw === 'hidden') {
      return raw;
    }
    return 'top';
  }

  private readPillVisualizerStyle(): PillVisualizerStyle {
    return normalizePillVisualizerStyle(this.settings?.get_string('pill-visualizer-style'));
  }

  private readSessionSettings(): SessionSettings {
    const settings = this.settings!;
    const rawMic = settings.get_string('mic-device').trim();
    return {
      micDevice: rawMic.length > 0 ? rawMic : null,
      livePreviewEnabled: settings.get_boolean('live-preview-enabled'),
      languageMode: this.readLanguageMode(),
      activeLanguagePack: settings.get_string('active-language-pack'),
      installedLanguagePacks: this.getInstalledPacks(),
      vadInstalled: Boolean(this.downloader?.isVadInstalled()),
      postProcessEnabled:
        settings.get_boolean('postprocess-enabled') ||
        settings.get_boolean('postprocess-translate-enabled'),
      postProcessFallbackToRaw: settings.get_boolean('postprocess-fallback-raw'),
    };
  }

  private async readPostProcessConfig(): Promise<PostProcessConfig> {
    const settings = this.settings!;
    const secretStore = this.secretStore!;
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
}
