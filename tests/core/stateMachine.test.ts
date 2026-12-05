import { describe, expect, it, vi } from 'vitest';
import { HistoryStore, type HistoryFileAdapter } from '../../src/core/history.js';
import {
  SessionController,
  type OutputSink,
  type SessionPostProcessor,
  type SessionSettings,
  type SettingsReader,
  type WorkerTransport,
} from '../../src/core/stateMachine.js';
import type {
  PartialText,
  SessionState,
  WorkerCommand,
  WorkerEvent,
} from '../../src/core/types.js';
import type { PostProcessCancellable, PostProcessConfig } from '../../src/postprocess/index.js';

function createMemoryHistoryStore(): HistoryStore {
  const files = new Map<string, string>();
  const adapter: HistoryFileAdapter = {
    exists: (p) => files.has(p),
    readText: (p) => {
      const val = files.get(p);
      if (val === undefined) throw new Error(`Missing file: ${p}`);
      return val;
    },
    writeTextAtomic: (p, content) => {
      files.set(p, content);
    },
    rename: (from, to) => {
      const val = files.get(from);
      if (val !== undefined) {
        files.set(to, val);
        files.delete(from);
      }
    },
  };
  return new HistoryStore({
    filePath: '/mem/history.json',
    fileAdapter: adapter,
  });
}

class FakeWorkerTransport implements WorkerTransport {
  readonly sent: WorkerCommand[] = [];
  private readonly eventListeners = new Set<(event: WorkerEvent) => void>();
  private readonly crashListeners = new Set<(reason: string) => void>();

  send(cmd: WorkerCommand): void {
    this.sent.push(cmd);
  }

  onEvent(listener: (event: WorkerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onCrash(listener: (reason: string) => void): () => void {
    this.crashListeners.add(listener);
    return () => {
      this.crashListeners.delete(listener);
    };
  }

  emitEvent(event: WorkerEvent): void {
    for (const listener of [...this.eventListeners]) {
      listener(event);
    }
  }

  emitCrash(reason: string): void {
    for (const listener of [...this.crashListeners]) {
      listener(reason);
    }
  }
}

const DEFAULT_SETTINGS: SessionSettings = {
  micDevice: 'alsa_input.default',
  livePreviewEnabled: true,
  languageMode: 'pinned',
  activeLanguagePack: 'en-fa',
  installedLanguagePacks: ['en-fa'],
  postProcessEnabled: true,
  postProcessFallbackToRaw: true,
};

const DEFAULT_PP_CONFIG: PostProcessConfig = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  thinkingLevel: 'minimal',
  systemPrompt: 'Clean up dictation.',
  timeoutSec: 30,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createHarness(overrides?: {
  settings?: Partial<SessionSettings>;
  postProcessConfig?: Partial<PostProcessConfig>;
  getPostProcessConfig?: () => PostProcessConfig | Promise<PostProcessConfig>;
  postProcessor?: SessionPostProcessor;
  outputSink?: OutputSink;
}) {
  const worker = new FakeWorkerTransport();
  const history = createMemoryHistoryStore();
  const outputs: string[] = [];
  const callOrder: string[] = [];

  const originalAdd = history.add.bind(history);
  vi.spyOn(history, 'add').mockImplementation((entry) => {
    callOrder.push(`history.add:${entry.status}`);
    return originalAdd(entry);
  });

  const outputSink: OutputSink = overrides?.outputSink ?? {
    output: vi.fn(async (text: string) => {
      callOrder.push(`output:${text}`);
      outputs.push(text);
    }),
  };

  const settingsState: SessionSettings = {
    ...DEFAULT_SETTINGS,
    ...overrides?.settings,
  };
  const ppConfig: PostProcessConfig = {
    ...DEFAULT_PP_CONFIG,
    ...overrides?.postProcessConfig,
  };

  const settingsReader: SettingsReader = {
    getSessionSettings: () => ({ ...settingsState }),
    getPostProcessConfig: () =>
      overrides?.getPostProcessConfig ? overrides.getPostProcessConfig() : { ...ppConfig },
  };

  const postProcessor: SessionPostProcessor = overrides?.postProcessor ?? {
    process: vi.fn(async (rawText: string) => `Cleaned: ${rawText}`),
  };

  const states: SessionState[] = [];
  const levels: number[][] = [];
  const partials: PartialText[] = [];
  const errors: Array<{ message: string; code?: string }> = [];

  const controller = new SessionController({
    worker,
    history,
    outputSink,
    settingsReader,
    postProcessor,
  });

  controller.onStateChange((state) => {
    states.push(state);
  });
  controller.onLevels((bars) => {
    levels.push(bars);
  });
  controller.onPartialText((partial) => {
    partials.push(partial);
  });
  controller.onError((message, code) => {
    errors.push({ message, code });
  });

  return {
    controller,
    worker,
    history,
    outputSink,
    postProcessor,
    settingsState,
    states,
    levels,
    partials,
    errors,
    outputs,
    callOrder,
  };
}

describe('SessionController', () => {
  it('runs full happy path: IDLE -> RECORDING -> TRANSCRIBING -> POST_PROCESSING -> OUTPUTTING -> IDLE', async () => {
    const h = createHarness();
    expect(h.controller.getState()).toBe('IDLE');

    h.controller.startRecording();
    expect(h.worker.sent).toEqual([
      {
        type: 'start_recording',
        device: 'alsa_input.default',
        live_preview: true,
        language_mode: 'pinned',
        active_pack: 'en-fa',
        installed_packs: ['en-fa'],
      },
    ]);

    h.worker.emitEvent({ type: 'levels', bars: [0.1, 0.5, 0.9] });
    h.worker.emitEvent({ type: 'partial_text', committed: 'hello', draft: 'wor' });

    expect(h.levels).toEqual([[0.1, 0.5, 0.9]]);
    expect(h.partials).toEqual([{ committed: 'hello', draft: 'wor' }]);

    h.controller.stopRecording();
    expect(h.worker.sent.at(-1)).toEqual({ type: 'stop_recording' });

    h.worker.emitEvent({
      type: 'transcription',
      text: 'hello world',
      pack: 'en-fa',
      detected_language: 'en',
      duration_ms: 1450,
    });

    await flushMicrotasks();

    expect(h.states).toEqual([
      'RECORDING',
      'TRANSCRIBING',
      'POST_PROCESSING',
      'OUTPUTTING',
      'IDLE',
    ]);
    expect(h.controller.getState()).toBe('IDLE');
    expect(h.outputs).toEqual(['Cleaned: hello world']);

    const entries = h.history.search('');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 'ok',
      rawText: 'hello world',
      processedText: 'Cleaned: hello world',
      languagePack: 'en-fa',
      detectedLanguage: 'en',
      durationMs: 1450,
      provider: 'openai',
      thinkingLevel: 'minimal',
    });

    // Data loss invariant: history persisted BEFORE output
    expect(h.callOrder).toEqual(['history.add:ok', 'output:Cleaned: hello world']);
  });

  it('suppresses partial_text updates and sends live_preview: false when livePreviewEnabled is false (Review Focus #4)', async () => {
    const h = createHarness({
      settings: { livePreviewEnabled: false, postProcessEnabled: false },
    });

    h.controller.startRecording();
    expect(h.worker.sent[0]).toEqual({
      type: 'start_recording',
      device: 'alsa_input.default',
      live_preview: false,
      language_mode: 'pinned',
      active_pack: 'en-fa',
      installed_packs: ['en-fa'],
    });

    h.worker.emitEvent({ type: 'levels', bars: [0.2, 0.4] });
    h.worker.emitEvent({ type: 'partial_text', committed: 'should', draft: 'not appear' });

    expect(h.levels).toEqual([[0.2, 0.4]]);
    expect(h.partials).toEqual([]);

    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'final text',
      pack: 'en-fa',
      detected_language: null,
      duration_ms: 800,
    });
    await flushMicrotasks();

    expect(h.outputs).toEqual(['final text']);
    expect(h.states).toEqual(['RECORDING', 'TRANSCRIBING', 'OUTPUTTING', 'IDLE']);
  });

  it('persists postprocess_failed with rawText and error AND outputs rawText when PostProcessor rejects with fallbackToRaw=true (Review Focus #5)', async () => {
    const h = createHarness({
      settings: { postProcessEnabled: true, postProcessFallbackToRaw: true },
      postProcessor: {
        process: vi.fn(async () => {
          throw new Error('HTTP 503: Upstream unavailable');
        }),
      },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'raw dictation words',
      pack: 'en-fa',
      detected_language: 'en',
      duration_ms: 2100,
    });

    await flushMicrotasks();

    expect(h.states).toEqual([
      'RECORDING',
      'TRANSCRIBING',
      'POST_PROCESSING',
      'OUTPUTTING',
      'IDLE',
    ]);
    expect(h.outputs).toEqual(['raw dictation words']);
    expect(h.errors).toEqual([
      { message: 'HTTP 503: Upstream unavailable', code: 'postprocess_failed' },
    ]);

    const entries = h.history.search('');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 'postprocess_failed',
      rawText: 'raw dictation words',
      error: 'HTTP 503: Upstream unavailable',
      languagePack: 'en-fa',
      durationMs: 2100,
      provider: 'openai',
      thinkingLevel: 'minimal',
    });
    expect(entries[0]?.processedText).toBeUndefined();

    // Data loss invariant: history persisted BEFORE fallback output
    expect(h.callOrder).toEqual(['history.add:postprocess_failed', 'output:raw dictation words']);
  });

  it('does not output rawText when PostProcessor rejects and fallbackToRaw=false', async () => {
    const h = createHarness({
      settings: { postProcessEnabled: true, postProcessFallbackToRaw: false },
      postProcessor: {
        process: vi.fn(async () => {
          throw new Error('Timeout');
        }),
      },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'kept in history',
      pack: 'en-fa',
      detected_language: null,
      duration_ms: 900,
    });

    await flushMicrotasks();

    expect(h.outputs).toEqual([]);
    expect(h.states).toEqual(['RECORDING', 'TRANSCRIBING', 'POST_PROCESSING', 'ERROR', 'IDLE']);
    expect(h.history.search('')).toHaveLength(1);
    expect(h.history.search('')[0]?.status).toBe('postprocess_failed');
  });

  it('cancels during RECORDING by sending cancel_recording and returning to IDLE without saving or outputting', async () => {
    const h = createHarness();

    h.controller.startRecording();
    h.controller.cancel();

    expect(h.worker.sent.at(-1)).toEqual({ type: 'cancel_recording' });
    expect(h.states).toEqual(['RECORDING', 'IDLE']);
    expect(h.controller.getState()).toBe('IDLE');

    // Late events after cancel are ignored
    h.worker.emitEvent({
      type: 'transcription',
      text: 'stale text',
      pack: 'en-fa',
      detected_language: null,
      duration_ms: 500,
    });
    await flushMicrotasks();

    expect(h.outputs).toEqual([]);
    expect(h.history.search('')).toEqual([]);
  });

  it('cancels during POST_PROCESSING and aborts in-flight post-process without saving or outputting', async () => {
    let resolveProcess!: (value: string) => void;
    let capturedCancellable: PostProcessCancellable | undefined;

    const h = createHarness({
      postProcessor: {
        process: vi.fn((_raw, _cfg, cancellable) => {
          capturedCancellable = cancellable;
          return new Promise<string>((resolve) => {
            resolveProcess = resolve;
          });
        }),
      },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'in flight',
      pack: 'en-fa',
      detected_language: null,
      duration_ms: 1000,
    });
    await flushMicrotasks();

    expect(h.controller.getState()).toBe('POST_PROCESSING');
    expect(capturedCancellable?.isCancelled()).toBe(false);

    h.controller.cancel();
    expect(capturedCancellable?.isCancelled()).toBe(true);
    expect(h.controller.getState()).toBe('IDLE');

    resolveProcess('late result');
    await flushMicrotasks();

    expect(h.outputs).toEqual([]);
    expect(h.history.search('')).toEqual([]);
  });

  it('records transcription_failed, emits ERROR, and returns to IDLE when worker crashes during TRANSCRIBING', () => {
    const h = createHarness();

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitCrash('Worker exited with signal 11');

    expect(h.states).toEqual(['RECORDING', 'TRANSCRIBING', 'ERROR', 'IDLE']);
    expect(h.controller.getState()).toBe('IDLE');
    expect(h.errors).toEqual([{ message: 'Worker exited with signal 11', code: 'worker_crashed' }]);

    const entries = h.history.search('');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 'transcription_failed',
      languagePack: 'en-fa',
      rawText: '',
      error: 'Worker exited with signal 11',
    });
  });

  it('supports invertPostProcess flag on startRecording', async () => {
    const h = createHarness({
      settings: { postProcessEnabled: true },
    });

    h.controller.startRecording(true);
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'bypass llm',
      pack: 'en-fa',
      detected_language: null,
      duration_ms: 400,
    });
    await flushMicrotasks();

    expect(h.postProcessor.process).not.toHaveBeenCalled();
    expect(h.outputs).toEqual(['bypass llm']);
    expect(h.states).toEqual(['RECORDING', 'TRANSCRIBING', 'OUTPUTTING', 'IDLE']);
  });

  it('retries post-processing for a failed history entry via retryPostProcess', async () => {
    const processMock = vi
      .fn<SessionPostProcessor['process']>()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce('Retried clean text');

    const h = createHarness({
      postProcessor: { process: processMock },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'needs cleanup',
      pack: 'en-fa',
      detected_language: 'en',
      duration_ms: 1200,
    });
    await flushMicrotasks();

    const failed = h.history.search('')[0]!;
    expect(failed.status).toBe('postprocess_failed');

    const updated = await h.controller.retryPostProcess(failed.id);
    expect(updated).toMatchObject({
      id: failed.id,
      status: 'ok',
      rawText: 'needs cleanup',
      processedText: 'Retried clean text',
    });
    expect(updated?.error).toBeUndefined();
  });

  it('emits no_language_pack error and does not start worker when no packs are installed', () => {
    const h = createHarness({
      settings: { installedLanguagePacks: [] },
    });

    h.controller.startRecording();

    expect(h.worker.sent).toEqual([]);
    expect(h.states).toEqual(['ERROR', 'IDLE']);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]?.code).toBe('no_language_pack');
  });

  it('emits vad_not_installed error when Silero VAD is missing', () => {
    const h = createHarness({
      settings: { vadInstalled: false },
    });

    h.controller.startRecording();

    expect(h.worker.sent).toEqual([]);
    expect(h.states).toEqual(['ERROR', 'IDLE']);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]?.code).toBe('vad_not_installed');
  });

  it('persists model, providerPresetName, and promptPresetName metadata on history entries', async () => {
    const h = createHarness({
      settings: { postProcessEnabled: true },
      postProcessConfig: {
        provider: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test',
        model: 'openai/gpt-4o-mini',
        thinkingLevel: 'low',
        systemPrompt: 'Clean it.',
        timeoutSec: 30,
        providerPresetName: 'OpenRouter',
        promptPresetName: 'Clean Dictation',
      },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'hello metadata',
      pack: 'en-fa',
      detected_language: 'en',
      duration_ms: 900,
    });
    await flushMicrotasks();

    const entry = h.history.search('')[0]!;
    expect(entry).toMatchObject({
      status: 'ok',
      provider: 'openai',
      model: 'openai/gpt-4o-mini',
      providerPresetName: 'OpenRouter',
      promptPresetName: 'Clean Dictation',
    });
  });

  it('persists translatedTo metadata on history entries when translation is configured', async () => {
    const h = createHarness({
      settings: { postProcessEnabled: true },
      postProcessConfig: {
        provider: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test',
        model: 'openai/gpt-4o-mini',
        thinkingLevel: 'off',
        systemPrompt: 'Translate to English.',
        timeoutSec: 30,
        providerPresetName: 'OpenRouter',
        translatedTo: 'English',
      },
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'سلام دنیا',
      pack: 'en-fa',
      detected_language: 'fa',
      duration_ms: 900,
    });
    await flushMicrotasks();

    const entry = h.history.search('')[0]!;
    expect(entry).toMatchObject({
      status: 'ok',
      translatedTo: 'English',
    });
  });

  it('clears stale translatedTo and promptPresetName when retrying post-processing with different modes', async () => {
    let currentConfig: PostProcessConfig = {
      provider: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-test',
      model: 'openai/gpt-4o-mini',
      thinkingLevel: 'off',
      systemPrompt: 'Translate to English.',
      timeoutSec: 30,
      providerPresetName: 'OpenRouter',
      promptPresetName: 'Clean Dictation',
      translatedTo: 'English',
    };

    const h = createHarness({
      settings: { postProcessEnabled: true },
      getPostProcessConfig: async () => currentConfig,
    });

    h.controller.startRecording();
    h.controller.stopRecording();
    h.worker.emitEvent({
      type: 'transcription',
      text: 'سلام دنیا',
      pack: 'en-fa',
      detected_language: 'fa',
      duration_ms: 900,
    });
    await flushMicrotasks();

    const initial = h.history.search('')[0]!;
    expect(initial.translatedTo).toBe('English');
    expect(initial.promptPresetName).toBe('Clean Dictation');

    // Retry with Translation OFF (Refining only) -> translatedTo must be cleared
    currentConfig = {
      ...currentConfig,
      translatedTo: undefined,
    };
    const afterRefineOnly = await h.controller.retryPostProcess(initial.id);
    expect(afterRefineOnly?.translatedTo).toBeUndefined();
    expect(afterRefineOnly?.promptPresetName).toBe('Clean Dictation');

    // Retry with Refining OFF (Translation only) -> promptPresetName must be cleared
    currentConfig = {
      ...currentConfig,
      promptPresetName: undefined,
      translatedTo: 'French',
    };
    const afterTranslateOnly = await h.controller.retryPostProcess(initial.id);
    expect(afterTranslateOnly?.promptPresetName).toBeUndefined();
    expect(afterTranslateOnly?.translatedTo).toBe('French');
  });
});
