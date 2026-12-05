import {
  PostProcessError,
  type PostProcessCancellable,
  type PostProcessConfig,
} from '../postprocess/index.js';
import type {
  HistoryEntry,
  LanguageMode,
  PartialText,
  SessionState,
  WorkerCommand,
  WorkerEvent,
} from './types.js';

export interface WorkerTransport {
  send(cmd: WorkerCommand): void;
  onEvent(listener: (event: WorkerEvent) => void): () => void;
  onCrash(listener: (reason: string) => void): () => void;
}

export interface OutputSink {
  output(text: string): Promise<void> | void;
}

export interface SessionSettings {
  micDevice: string | null;
  livePreviewEnabled: boolean;
  languageMode: LanguageMode;
  activeLanguagePack: string;
  installedLanguagePacks: string[];
  vadInstalled?: boolean;
  postProcessEnabled: boolean;
  postProcessFallbackToRaw: boolean;
}

export interface SettingsReader {
  getSessionSettings(): SessionSettings;
  getPostProcessConfig(): Promise<PostProcessConfig> | PostProcessConfig;
}

export interface SessionHistoryStore {
  add(entry: Omit<HistoryEntry, 'id'>): HistoryEntry;
  update(id: string, patch: Partial<HistoryEntry>): HistoryEntry | null;
  search(query: string): HistoryEntry[];
}

export interface SessionPostProcessor {
  process(
    rawText: string,
    config: PostProcessConfig,
    cancellable?: PostProcessCancellable,
  ): Promise<string>;
}

export interface SessionControllerOptions {
  worker: WorkerTransport;
  history: SessionHistoryStore;
  outputSink: OutputSink;
  settingsReader: SettingsReader;
  postProcessor: SessionPostProcessor;
  now?: () => number;
}

interface CancellableToken extends PostProcessCancellable {
  cancel(): void;
}

function createCancellableToken(): CancellableToken {
  let cancelled = false;
  const listeners = new Set<() => void>();

  return {
    isCancelled: () => cancelled,
    onCancel: (listener: () => void) => {
      if (cancelled) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      for (const listener of [...listeners]) {
        listener();
      }
      listeners.clear();
    },
  };
}

interface ActiveSession {
  readonly id: number;
  readonly startedAtMs: number;
  readonly activePack: string;
  readonly livePreviewEnabled: boolean;
  readonly shouldPostProcess: boolean;
  readonly fallbackToRaw: boolean;
  readonly cancellable: CancellableToken;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Pure TypeScript dictation session state machine.
 * Coordinates worker commands/events, optional LLM post-processing, history persistence,
 * and final output delivery without any GJS runtime imports.
 */
export class SessionController {
  private readonly worker: WorkerTransport;
  private readonly history: SessionHistoryStore;
  private readonly outputSink: OutputSink;
  private readonly settingsReader: SettingsReader;
  private readonly postProcessor: SessionPostProcessor;
  private readonly now: () => number;

  private state: SessionState = 'IDLE';
  private sessionSeq = 0;
  private activeSession: ActiveSession | null = null;
  private destroyed = false;

  private readonly stateListeners = new Set<
    (state: SessionState, previousState: SessionState) => void
  >();
  private readonly levelsListeners = new Set<(bars: number[]) => void>();
  private readonly partialTextListeners = new Set<(partial: PartialText) => void>();
  private readonly errorListeners = new Set<(message: string, code?: string) => void>();

  private readonly unsubWorkerEvent: () => void;
  private readonly unsubWorkerCrash: () => void;

  constructor(options: SessionControllerOptions) {
    this.worker = options.worker;
    this.history = options.history;
    this.outputSink = options.outputSink;
    this.settingsReader = options.settingsReader;
    this.postProcessor = options.postProcessor;
    this.now = options.now ?? (() => Date.now());

    this.unsubWorkerEvent = this.worker.onEvent((event) => {
      this.handleWorkerEvent(event);
    });
    this.unsubWorkerCrash = this.worker.onCrash((reason) => {
      this.handleWorkerCrash(reason);
    });
  }

  getState(): SessionState {
    return this.state;
  }

  onStateChange(listener: (state: SessionState, previousState: SessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onLevels(listener: (bars: number[]) => void): () => void {
    this.levelsListeners.add(listener);
    return () => {
      this.levelsListeners.delete(listener);
    };
  }

  onPartialText(listener: (partial: PartialText) => void): () => void {
    this.partialTextListeners.add(listener);
    return () => {
      this.partialTextListeners.delete(listener);
    };
  }

  onError(listener: (message: string, code?: string) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  startRecording(invertPostProcess = false): void {
    if (this.destroyed || this.state !== 'IDLE') {
      return;
    }

    const settings = this.settingsReader.getSessionSettings();

    if (settings.installedLanguagePacks.length === 0) {
      this.emitError(
        'No language pack downloaded. Open Preferences → Languages to download one.',
        'no_language_pack',
      );
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
      return;
    }

    if (settings.vadInstalled === false) {
      this.emitError(
        'Speech detector (Silero VAD) is missing. Download a language pack in Preferences → Languages.',
        'vad_not_installed',
      );
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
      return;
    }

    if (
      settings.languageMode === 'pinned' &&
      !settings.installedLanguagePacks.includes(settings.activeLanguagePack)
    ) {
      this.emitError(
        `Language pack "${settings.activeLanguagePack}" is not downloaded. Open Preferences → Languages.`,
        'pack_not_installed',
      );
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
      return;
    }

    const shouldPostProcess = invertPostProcess
      ? !settings.postProcessEnabled
      : settings.postProcessEnabled;

    const session: ActiveSession = {
      id: ++this.sessionSeq,
      startedAtMs: this.now(),
      activePack: settings.activeLanguagePack,
      livePreviewEnabled: settings.livePreviewEnabled,
      shouldPostProcess,
      fallbackToRaw: settings.postProcessFallbackToRaw,
      cancellable: createCancellableToken(),
    };

    this.activeSession = session;
    this.transitionTo('RECORDING');

    const device =
      settings.micDevice && settings.micDevice.trim().length > 0 ? settings.micDevice : null;

    try {
      this.worker.send({
        type: 'start_recording',
        device,
        live_preview: settings.livePreviewEnabled,
        language_mode: settings.languageMode,
        active_pack: settings.activeLanguagePack,
        installed_packs: [...settings.installedLanguagePacks],
      });
    } catch (err) {
      this.activeSession = null;
      this.emitError(formatError(err), 'worker_send_failed');
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
    }
  }

  stopRecording(): void {
    if (this.destroyed || this.state !== 'RECORDING' || !this.activeSession) {
      return;
    }

    this.transitionTo('TRANSCRIBING');
    try {
      this.worker.send({ type: 'stop_recording' });
    } catch (err) {
      const session = this.activeSession;
      this.activeSession = null;
      this.recordTranscriptionFailure(session, formatError(err));
      this.emitError(formatError(err), 'worker_send_failed');
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
    }
  }

  cancel(): void {
    if (this.destroyed || this.state === 'IDLE') {
      return;
    }

    const prevState = this.state;
    const session = this.activeSession;
    this.activeSession = null;
    session?.cancellable.cancel();

    if (prevState === 'RECORDING' || prevState === 'TRANSCRIBING') {
      try {
        this.worker.send({ type: 'cancel_recording' });
      } catch {
        // Best-effort cancel notification to worker.
      }
    }

    this.transitionTo('IDLE');
  }

  async retryPostProcess(historyId: string): Promise<HistoryEntry | null> {
    if (this.destroyed) {
      return null;
    }

    const entry = this.history.search('').find((item) => item.id === historyId);
    if (!entry || entry.rawText.trim().length === 0) {
      return null;
    }

    let config: PostProcessConfig | undefined;
    try {
      config = await this.settingsReader.getPostProcessConfig();
      const processedText = await this.postProcessor.process(entry.rawText, config);
      return this.history.update(entry.id, {
        status: 'ok',
        processedText,
        provider: config.provider,
        model: config.model,
        ...(config.providerPresetName ? { providerPresetName: config.providerPresetName } : {}),
        ...(config.promptPresetName ? { promptPresetName: config.promptPresetName } : {}),
        ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
        thinkingLevel: config.thinkingLevel,
        error: undefined,
      });
    } catch (err) {
      const errorMessage = formatError(err);
      this.emitError(errorMessage, 'postprocess_failed');
      return this.history.update(entry.id, {
        status: 'postprocess_failed',
        ...(config
          ? {
              provider: config.provider,
              model: config.model,
              ...(config.providerPresetName
                ? { providerPresetName: config.providerPresetName }
                : {}),
              ...(config.promptPresetName ? { promptPresetName: config.promptPresetName } : {}),
              ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
              thinkingLevel: config.thinkingLevel,
            }
          : {}),
        error: errorMessage,
      });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeSession?.cancellable.cancel();
    this.activeSession = null;
    this.unsubWorkerEvent();
    this.unsubWorkerCrash();
    this.stateListeners.clear();
    this.levelsListeners.clear();
    this.partialTextListeners.clear();
    this.errorListeners.clear();
  }

  private handleWorkerEvent(event: WorkerEvent): void {
    if (this.destroyed) return;

    switch (event.type) {
      case 'levels': {
        if (this.state === 'RECORDING' && this.activeSession) {
          for (const listener of [...this.levelsListeners]) {
            listener(event.bars);
          }
        }
        break;
      }

      case 'partial_text': {
        if (
          this.state === 'RECORDING' &&
          this.activeSession &&
          this.activeSession.livePreviewEnabled
        ) {
          const partial: PartialText = {
            committed: event.committed,
            draft: event.draft,
          };
          for (const listener of [...this.partialTextListeners]) {
            listener(partial);
          }
        }
        break;
      }

      case 'transcription': {
        if (this.state !== 'TRANSCRIBING' || !this.activeSession) {
          return;
        }
        void this.handleTranscription(this.activeSession, event);
        break;
      }

      case 'error': {
        if ((this.state === 'RECORDING' || this.state === 'TRANSCRIBING') && this.activeSession) {
          const session = this.activeSession;
          this.activeSession = null;
          session.cancellable.cancel();
          this.recordTranscriptionFailure(session, event.message);
          this.emitError(event.message, event.code);
          this.transitionTo('ERROR');
          this.transitionTo('IDLE');
        } else {
          this.emitError(event.message, event.code);
        }
        break;
      }

      case 'ready':
      case 'devices':
        break;
    }
  }

  private handleWorkerCrash(reason: string): void {
    if (this.destroyed) return;

    if ((this.state === 'RECORDING' || this.state === 'TRANSCRIBING') && this.activeSession) {
      const session = this.activeSession;
      this.activeSession = null;
      session.cancellable.cancel();
      this.recordTranscriptionFailure(session, reason);
      this.emitError(reason, 'worker_crashed');
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
    }
  }

  private async handleTranscription(
    session: ActiveSession,
    event: Extract<WorkerEvent, { type: 'transcription' }>,
  ): Promise<void> {
    const rawText = event.text;
    const pack = event.pack || session.activePack;
    const detectedLanguage = event.detected_language ?? undefined;
    const durationMs = event.duration_ms;

    if (rawText.trim().length === 0) {
      if (this.isCurrentSession(session)) {
        this.activeSession = null;
        this.transitionTo('IDLE');
      }
      return;
    }

    if (!session.shouldPostProcess) {
      // Data loss invariant: persist history BEFORE outputting.
      this.history.add({
        timestamp: new Date(this.now()).toISOString(),
        durationMs,
        languagePack: pack,
        ...(detectedLanguage !== undefined ? { detectedLanguage } : {}),
        status: 'ok',
        rawText,
      });

      await this.deliverOutput(session, rawText);
      return;
    }

    this.transitionTo('POST_PROCESSING');

    let config: PostProcessConfig | undefined;
    try {
      config = await this.settingsReader.getPostProcessConfig();
      if (!this.isCurrentSession(session) || session.cancellable.isCancelled()) {
        return;
      }

      const processedText = await this.postProcessor.process(rawText, config, session.cancellable);
      if (!this.isCurrentSession(session) || session.cancellable.isCancelled()) {
        return;
      }

      // Data loss invariant: persist history BEFORE outputting.
      this.history.add({
        timestamp: new Date(this.now()).toISOString(),
        durationMs,
        languagePack: pack,
        ...(detectedLanguage !== undefined ? { detectedLanguage } : {}),
        status: 'ok',
        rawText,
        processedText,
        provider: config.provider,
        model: config.model,
        ...(config.providerPresetName ? { providerPresetName: config.providerPresetName } : {}),
        ...(config.promptPresetName ? { promptPresetName: config.promptPresetName } : {}),
        ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
        thinkingLevel: config.thinkingLevel,
      });

      await this.deliverOutput(session, processedText);
    } catch (err) {
      if (
        !this.isCurrentSession(session) ||
        session.cancellable.isCancelled() ||
        (err instanceof PostProcessError && err.code === 'cancelled')
      ) {
        return;
      }

      const errorMessage = formatError(err);

      // Data loss invariant: persist failed post-processing attempt BEFORE fallback output.
      this.history.add({
        timestamp: new Date(this.now()).toISOString(),
        durationMs,
        languagePack: pack,
        ...(detectedLanguage !== undefined ? { detectedLanguage } : {}),
        status: 'postprocess_failed',
        rawText,
        ...(config
          ? {
              provider: config.provider,
              model: config.model,
              ...(config.providerPresetName
                ? { providerPresetName: config.providerPresetName }
                : {}),
              ...(config.promptPresetName ? { promptPresetName: config.promptPresetName } : {}),
              ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
              thinkingLevel: config.thinkingLevel,
            }
          : {}),
        error: errorMessage,
      });

      this.emitError(errorMessage, 'postprocess_failed');

      if (session.fallbackToRaw) {
        await this.deliverOutput(session, rawText);
      } else {
        this.activeSession = null;
        this.transitionTo('ERROR');
        this.transitionTo('IDLE');
      }
    }
  }

  private async deliverOutput(session: ActiveSession, text: string): Promise<void> {
    if (!this.isCurrentSession(session)) {
      return;
    }

    this.transitionTo('OUTPUTTING');
    try {
      await this.outputSink.output(text);
      if (!this.isCurrentSession(session)) {
        return;
      }
      this.activeSession = null;
      this.transitionTo('IDLE');
    } catch (err) {
      if (!this.isCurrentSession(session)) {
        return;
      }
      this.activeSession = null;
      this.emitError(formatError(err), 'output_failed');
      this.transitionTo('ERROR');
      this.transitionTo('IDLE');
    }
  }

  private recordTranscriptionFailure(session: ActiveSession, errorMessage: string): void {
    this.history.add({
      timestamp: new Date(this.now()).toISOString(),
      durationMs: Math.max(0, this.now() - session.startedAtMs),
      languagePack: session.activePack,
      status: 'transcription_failed',
      rawText: '',
      error: errorMessage,
    });
  }

  private isCurrentSession(session: ActiveSession): boolean {
    return !this.destroyed && this.activeSession?.id === session.id;
  }

  private transitionTo(nextState: SessionState): void {
    if (this.state === nextState) {
      return;
    }
    const previousState = this.state;
    this.state = nextState;
    for (const listener of [...this.stateListeners]) {
      listener(nextState, previousState);
    }
  }

  private emitError(message: string, code?: string): void {
    for (const listener of [...this.errorListeners]) {
      listener(message, code);
    }
  }
}
