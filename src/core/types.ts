export type SessionState =
  'IDLE' | 'RECORDING' | 'TRANSCRIBING' | 'POST_PROCESSING' | 'OUTPUTTING' | 'ERROR';

export interface PartialText {
  committed: string;
  draft: string;
}

export type ActivationMode = 'toggle' | 'hold';

export type OutputMode = 'direct-paste' | 'clipboard-only' | 'direct-type';

export type PillPosition = 'bottom' | 'top' | 'hidden';

export type PillVisualizerStyle =
  'bars' | 'dot-matrix' | 'liquid-wave' | 'oscilloscope' | 'pulse-orbit' | 'horizon-dots';

export type LanguageMode = 'auto' | 'pinned';

export type PostProcessProvider = 'openai' | 'gemini' | 'anthropic';

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';

export interface PromptPreset {
  id: string;
  name: string;
  prompt: string;
  builtIn?: boolean;
}

export interface ProviderPreset {
  id: string;
  name: string;
  provider: PostProcessProvider;
  baseUrl: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

export type HistoryStatus = 'ok' | 'postprocess_failed' | 'transcription_failed';

export interface HistoryEntry {
  id: string;
  timestamp: string;
  durationMs: number;
  languagePack: string;
  detectedLanguage?: string;
  status: HistoryStatus;
  rawText: string;
  processedText?: string;
  provider?: PostProcessProvider;
  model?: string;
  providerPresetName?: string;
  promptPresetName?: string;
  thinkingLevel?: ThinkingLevel;
  error?: string;
}

export interface ModelFileMeta {
  readonly id: string;
  readonly filename: string;
  readonly archiveFilename: string;
  readonly url: string;
  readonly approxSizeBytes: number;
  readonly sha256?: string;
}

export interface LanguagePackMeta extends ModelFileMeta {
  readonly name: string;
  readonly languages: readonly string[];
  readonly priority: number;
  readonly recommended?: boolean;
}

export type DownloadStage = 'downloading' | 'decompressing' | 'verifying';

export interface DownloadProgress {
  assetId: string;
  stage: DownloadStage;
  bytesDownloaded: number;
  totalBytes: number;
  fraction: number;
}

export interface DownloadCancellable {
  isCancelled(): boolean;
  onCancel?(listener: () => void): () => void;
}

export interface AudioDevice {
  id: string;
  name: string;
}

export type WorkerCommand =
  | {
      type: 'load_models';
      models_dir: string;
      active_pack: string;
      enable_lid: boolean;
      threads: number;
    }
  | {
      type: 'start_recording';
      device: string | null;
      live_preview: boolean;
      language_mode: LanguageMode;
      active_pack: string;
      installed_packs: string[];
    }
  | { type: 'stop_recording' }
  | { type: 'cancel_recording' }
  | { type: 'list_devices' }
  | { type: 'shutdown' };

export type WorkerEvent =
  | {
      type: 'ready';
      loaded_pack: string | null;
      lid_loaded: boolean;
    }
  | {
      type: 'levels';
      bars: number[];
    }
  | {
      type: 'partial_text';
      committed: string;
      draft: string;
    }
  | {
      type: 'transcription';
      text: string;
      pack: string;
      detected_language: string | null;
      duration_ms: number;
    }
  | {
      type: 'devices';
      devices: AudioDevice[];
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };
