import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import { getSetupStep } from './core/setup.js';
import type { ModelDownloader } from './core/downloader.js';
import { formatOsdErrorMessage } from './core/errorMessage.js';
import { createGjsModelDownloader, getDefaultModelsDir } from './core/gjsDownloaderAdapter.js';
import { createGjsHistoryStore } from './core/gjsHistoryAdapter.js';
import { getHelperPath } from './core/helperPath.js';
import { REVEAL_STYLES, type RevealStyle } from './core/textReveal.js';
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
import { AudioDucker } from './platform/audioDucker.js';
import { HotkeyManager } from './platform/hotkeys.js';
import { WaylandOutputSink } from './platform/output.js';
import { ShellSoundPlayer } from './platform/soundPlayer.js';
import { GjsHttpClient } from './postprocess/gjsHttpClient.js';
import {
  cyclePromptPreset,
  cycleProviderPreset,
  PostProcessError,
  PostProcessor,
  resolveActiveProviderPreset,
  resolvePostProcessRequestConfig,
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
  private audioDucker: AudioDucker | null = null;
  private soundPlayer: ShellSoundPlayer | null = null;

  private setupNotice: MessageTray.Notification | null = null;
  private setupTimer = 0;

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

    this.workerClient = new WorkerClient({ getHelperPath });
    this.outputSink = new WaylandOutputSink({ settings });
    this.audioDucker = new AudioDucker();
    this.soundPlayer = new ShellSoundPlayer();
    this.pill = new FloatingPill({
      position: this.readPillPosition(),
      visualizerStyle: this.readPillVisualizerStyle(),
      visualizerSensitivity: settings.get_int('pill-visualizer-sensitivity'),
      livePreviewEnabled: settings.get_boolean('live-preview-enabled'),
      livePreviewMaxLines: settings.get_int('live-preview-max-lines'),
      livePreviewWidth: settings.get_int('live-preview-width'),
      livePreviewCentered: settings.get_boolean('live-preview-center'),
      livePreviewFont: settings.get_string('live-preview-font'),
      livePreviewLineHeight: settings.get_double('live-preview-line-height'),
      livePreviewAnimation: this.readPreviewAnimation(),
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
        this.startRecording();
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
      this.sessionController.onStateChange((state, previousState) => {
        this.handleStateChange(state, previousState);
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
    this.refreshSetup(true);
  }

  private refreshSetup(notify = false): void {
    if (!this.settings || !this.downloader) return;
    const step = getSetupStep(this.settings, this.downloader);
    this.panelIndicator?.setSetupRequired(Boolean(step));
    if (!step) {
      this.setupNotice?.destroy();
      if (this.setupTimer) {
        GLib.Source.remove(this.setupTimer);
        this.setupTimer = 0;
        if (this.sessionController?.getState() === 'IDLE') this.sendLoadModels();
      }
      return;
    }
    if (this.setupNotice) {
      if (this.setupNotice.body !== step.message) this.setupNotice.body = step.message;
    } else if (notify) {
      const source = MessageTray.getSystemSource();
      const notice = new MessageTray.Notification({
        source,
        title: 'Finish setting up Transcriber',
        body: step.message,
      });
      notice.addAction('Open Preferences', () => this.openPreferences());
      notice.connect('activated', () => this.openPreferences());
      notice.connect('destroy', () => {
        this.setupNotice = null;
      });
      this.setupNotice = notice;
      source.addNotification(notice);
    }
    if (!this.setupTimer) {
      this.setupTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
        this.refreshSetup();
        return this.setupTimer ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
      });
    }
  }

  override disable(): void {
    if (this.setupTimer) {
      GLib.Source.remove(this.setupTimer);
      this.setupTimer = 0;
    }
    this.setupNotice?.destroy();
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

    this.audioDucker?.destroy();
    this.audioDucker = null;
    this.soundPlayer = null;

    this.workerClient?.destroy();
    this.workerClient = null;

    this.postProcessor = null;
    this.secretStore = null;
    this.downloader = null;
    this.historyStore = null;
    this.settings = null;
  }

  private handleStateChange(state: SessionState, previousState: SessionState): void {
    this.hotkeyManager?.onSessionStateChanged(state);
    this.panelIndicator?.setState(state);
    this.pill?.setState(state);

    const settings = this.settings;
    if (!settings) {
      return;
    }

    const soundCuesEnabled = settings.get_boolean('sound-cues-enabled');

    if (state === 'RECORDING') {
      if (soundCuesEnabled) {
        this.soundPlayer?.play(
          settings.get_string('sound-cue-start'),
          'Dictation recording started',
        );
      }
      if (settings.get_boolean('audio-ducking-enabled')) {
        this.audioDucker?.duck(settings.get_int('audio-ducking-volume'));
      }
      return;
    }

    if (previousState === 'RECORDING') {
      this.audioDucker?.restore();
      if (state === 'TRANSCRIBING' && soundCuesEnabled) {
        this.soundPlayer?.play(
          settings.get_string('sound-cue-stop'),
          'Dictation recording stopped',
        );
      }
      return;
    }

    if (previousState === 'OUTPUTTING' && state === 'IDLE' && soundCuesEnabled) {
      this.soundPlayer?.play(settings.get_string('sound-cue-complete'), 'Dictation completed');
    }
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
      settings.connect('changed::live-preview-width', () => {
        this.pill?.setLivePreviewWidth(settings.get_int('live-preview-width'));
      }),
      settings.connect('changed::live-preview-center', () => {
        this.pill?.setLivePreviewCentered(settings.get_boolean('live-preview-center'));
      }),
      settings.connect('changed::live-preview-font', () => {
        this.pill?.setLivePreviewFont(settings.get_string('live-preview-font'));
      }),
      settings.connect('changed::live-preview-line-height', () => {
        this.pill?.setLivePreviewLineHeight(settings.get_double('live-preview-line-height'));
      }),
      settings.connect('changed::live-preview-animation', () => {
        this.pill?.setLivePreviewAnimation(this.readPreviewAnimation());
      }),
      settings.connect('changed::panel-indicator-enabled', () => {
        this.syncPanelIndicator();
        this.refreshSetup();
      }),
      settings.connect('changed::panel-indicator-box', () => {
        this.repositionPanelIndicator();
      }),
      settings.connect('changed::panel-indicator-offset', () => {
        this.repositionPanelIndicator();
      }),
      settings.connect('changed::record-hotkey', () => this.refreshSetup()),
      settings.connect('changed::active-language-pack', () => {
        this.sendLoadModels();
        this.refreshSetup();
      }),
      settings.connect('changed::language-mode', () => {
        this.sendLoadModels();
        this.refreshSetup();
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
          this.startRecording();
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
        onMenuOpened: () => this.refreshSetup(),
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
    this.refreshSetup();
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
      nextEnabled ? 'document-edit-symbolic' : 'action-unavailable-symbolic',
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

  private startRecording(): void {
    if (!this.workerClient?.isRunning()) {
      if (!GLib.file_test(getHelperPath(), GLib.FileTest.IS_EXECUTABLE)) {
        this.refreshSetup(true);
        return;
      }
      this.sendLoadModels();
    }
    this.sessionController?.startRecording();
  }

  private sendLoadModels(): void {
    if (!this.settings || !this.workerClient) {
      return;
    }

    const helperPath = getHelperPath();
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

  private readPreviewAnimation(): RevealStyle {
    const raw = this.settings?.get_string('live-preview-animation');
    return REVEAL_STYLES.find((style) => style === raw) ?? 'rise';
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
    const providerPresetsJson = settings.get_string('postprocess-provider-presets-json');
    const activeProviderPresetId = settings.get_string('postprocess-provider-preset-id');
    const activeProvider = resolveActiveProviderPreset(providerPresetsJson, activeProviderPresetId);
    if (!activeProvider) {
      throw new PostProcessError('No LLM provider configured', { code: 'invalid_config' });
    }

    const apiKey = await secretStore.getPresetApiKey(activeProvider.id, activeProvider.provider);
    return resolvePostProcessRequestConfig({
      providerPresetsJson,
      activeProviderPresetId,
      promptsJson: settings.get_string('postprocess-prompts-json'),
      activePromptId: settings.get_string('postprocess-prompt-id'),
      refineEnabled: settings.get_boolean('postprocess-enabled'),
      translateEnabled: settings.get_boolean('postprocess-translate-enabled'),
      targetLanguage: settings.get_string('postprocess-translate-language'),
      apiKey,
      timeoutSec: settings.get_int('postprocess-timeout-sec'),
    });
  }
}
