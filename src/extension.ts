import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import type { ModelDownloader } from './core/downloader.js';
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
  PostProcessProvider,
  PromptPreset,
  SessionState,
  ThinkingLevel,
} from './core/types.js';
import { WorkerClient } from './core/workerClient.js';
import { HotkeyManager } from './platform/hotkeys.js';
import { WaylandOutputSink } from './platform/output.js';
import { GjsHttpClient } from './postprocess/gjsHttpClient.js';
import {
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  PostProcessor,
  type PostProcessConfig,
} from './postprocess/index.js';
import { SecretStore } from './postprocess/secrets.js';
import { PanelIndicator, type PanelIndicatorInstance } from './ui/panelIndicator.js';
import { FloatingPill } from './ui/pill.js';

const MAX_HELPER_THREADS = 4;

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

function parseCustomPresets(rawJson: string): PromptPreset[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: PromptPreset[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.id === 'string' &&
        rec.id.trim().length > 0 &&
        typeof rec.name === 'string' &&
        rec.name.trim().length > 0 &&
        typeof rec.prompt === 'string'
      ) {
        result.push({
          id: rec.id,
          name: rec.name,
          prompt: rec.prompt,
          builtIn: rec.builtIn === true,
        });
      }
    }
    return result;
  } catch {
    return [];
  }
}

function resolveActiveSystemPrompt(settings: Gio.Settings): string {
  const custom = parseCustomPresets(settings.get_string('postprocess-prompts-json'));
  const customById = new Map<string, PromptPreset>(custom.map((preset) => [preset.id, preset]));

  const merged: PromptPreset[] = DEFAULT_PROMPT_PRESETS.map((builtIn) => {
    const override = customById.get(builtIn.id);
    if (override) {
      customById.delete(builtIn.id);
      return {
        ...builtIn,
        prompt: override.prompt,
        builtIn: true,
      };
    }
    return { ...builtIn };
  });

  for (const extra of customById.values()) {
    merged.push(extra);
  }

  const activeId = settings.get_string('postprocess-prompt-id');
  const match = merged.find((preset) => preset.id === activeId) ?? merged[0];
  return match?.prompt ?? DEFAULT_PROMPT_PRESETS[0]!.prompt;
}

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
  private lastErrorMessage: string | null = null;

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
      livePreviewEnabled: settings.get_boolean('live-preview-enabled'),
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
      onStartRecording: (invertPostProcess) => {
        this.sessionController?.startRecording(invertPostProcess);
      },
      onStopRecording: () => {
        this.sessionController?.stopRecording();
      },
      onCancel: () => {
        this.sessionController?.cancel();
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
      this.sessionController.onError((message) => {
        this.lastErrorMessage = message;
        if (this.sessionController?.getState() === 'IDLE') {
          this.pill?.setState('ERROR', message);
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
    this.lastErrorMessage = null;
  }

  private getHelperPath(): string {
    return GLib.build_filenamev([this.path, 'bin', 'transcriber-helper']);
  }

  private handleStateChange(state: SessionState, previousState: SessionState): void {
    if (state === 'RECORDING') {
      this.lastErrorMessage = null;
    }

    this.hotkeyManager?.onSessionStateChanged(state);
    this.panelIndicator?.setState(state);

    if (state === 'ERROR') {
      this.pill?.setState('ERROR', this.lastErrorMessage ?? undefined);
      return;
    }

    // SessionController transitions ERROR -> IDLE immediately; keep the error pill visible
    // until FloatingPill's auto-hide timer fires or the user starts a new recording.
    if (state === 'IDLE' && previousState === 'ERROR') {
      return;
    }

    this.pill?.setState(state);
  }

  private connectSettingsSignals(settings: Gio.Settings): void {
    this.settingsSignalIds.push(
      settings.connect('changed::pill-position', () => {
        this.pill?.setPosition(this.readPillPosition());
      }),
      settings.connect('changed::live-preview-enabled', () => {
        this.pill?.setLivePreviewEnabled(settings.get_boolean('live-preview-enabled'));
      }),
      settings.connect('changed::panel-indicator-enabled', () => {
        this.syncPanelIndicator();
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
      });
      Main.panel.addToStatusArea(this.uuid, indicator, 1, 'right');
      indicator.setState(this.sessionController?.getState() ?? 'IDLE');
      this.panelIndicator = indicator;
    } else if (!enabled && this.panelIndicator) {
      this.panelIndicator.destroy();
      this.panelIndicator = null;
    }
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
    if (raw === 'top' || raw === 'hidden') {
      return raw;
    }
    return 'bottom';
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
      postProcessEnabled: settings.get_boolean('postprocess-enabled'),
      postProcessFallbackToRaw: settings.get_boolean('postprocess-fallback-raw'),
    };
  }

  private async readPostProcessConfig(): Promise<PostProcessConfig> {
    const settings = this.settings!;
    const secretStore = this.secretStore!;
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
      systemPrompt: resolveActiveSystemPrompt(settings),
      timeoutSec: settings.get_int('postprocess-timeout-sec'),
    };
  }
}
