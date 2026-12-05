import { buildAnthropicRequest, parseAnthropicResponse } from './anthropic.js';
import { filterModels } from './fuzzy.js';
import { buildGeminiRequest, buildGeminiThinkingConfig, parseGeminiResponse } from './gemini.js';
import { buildListModelsRequest, parseListModelsResponse } from './models.js';
import { buildOpenAiRequest, parseOpenAiResponse } from './openai.js';
import {
  buildComposedInstructions,
  buildPostProcessSystemPrompt,
  formatTranscriptionUserMessage,
  stripTranscriptionWrapper,
  type PostProcessPromptOptions,
} from './promptFraming.js';
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  isPresetTranslationLanguage,
  QUICK_TRANSLATION_LANGUAGES,
  resolveTranslationLanguage,
  TRANSLATION_LANGUAGES,
} from './translationLanguages.js';
import {
  addCustomPreset,
  cyclePromptPreset,
  deleteCustomPreset,
  mergePromptPresets,
  movePromptPreset,
  parseCustomPresets,
  renameCustomPreset,
  resolveActivePromptPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
  updatePromptPreset,
} from './presets.js';
import {
  addProviderPreset,
  cycleProviderPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  moveProviderPreset,
  parseProviderPresets,
  renameProviderPreset,
  resolveActiveProviderPreset,
  updateProviderPreset,
  type LegacyProviderSettings,
} from './providerPresets.js';
import {
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  normalizeBaseUrl,
  PostProcessError,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type ListModelsHttpRequest,
  type ModelListConfig,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessErrorCode,
  type PostProcessProvider,
  type PromptPreset,
  type ProviderPreset,
  type TestConnectionResult,
  type ThinkingLevel,
} from './types.js';

export {
  addCustomPreset,
  addProviderPreset,
  buildAnthropicRequest,
  buildComposedInstructions,
  buildGeminiRequest,
  buildGeminiThinkingConfig,
  buildListModelsRequest,
  buildOpenAiRequest,
  buildPostProcessSystemPrompt,
  cyclePromptPreset,
  cycleProviderPreset,
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  DEFAULT_TRANSLATION_LANGUAGE,
  deleteCustomPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  filterModels,
  formatTranscriptionUserMessage,
  isPresetTranslationLanguage,
  mergePromptPresets,
  movePromptPreset,
  moveProviderPreset,
  normalizeBaseUrl,
  parseAnthropicResponse,
  parseCustomPresets,
  parseGeminiResponse,
  parseListModelsResponse,
  parseOpenAiResponse,
  parseProviderPresets,
  PostProcessError,
  QUICK_TRANSLATION_LANGUAGES,
  renameCustomPreset,
  renameProviderPreset,
  resolveActivePromptPreset,
  resolveActiveProviderPreset,
  resolveActiveSystemPrompt,
  resolveTranslationLanguage,
  stripTranscriptionWrapper,
  TRANSLATION_LANGUAGES,
  updatePresetPrompt,
  updatePromptPreset,
  updateProviderPreset,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type LegacyProviderSettings,
  type ListModelsHttpRequest,
  type ModelListConfig,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessConfig,
  type PostProcessErrorCode,
  type PostProcessPromptOptions,
  type PostProcessProvider,
  type PromptPreset,
  type ProviderPreset,
  type TestConnectionResult,
  type ThinkingLevel,
};

export interface ResolvePostProcessRequestInput {
  providerPresetsJson: string;
  activeProviderPresetId: string;
  promptsJson: string;
  activePromptId: string;
  refineEnabled: boolean;
  translateEnabled: boolean;
  targetLanguage: string;
  apiKey: string;
  timeoutSec: number;
}

export function resolvePostProcessRequestConfig(
  input: ResolvePostProcessRequestInput,
): PostProcessConfig {
  const activeProvider = resolveActiveProviderPreset(
    input.providerPresetsJson,
    input.activeProviderPresetId,
  );
  if (!activeProvider) {
    throw new PostProcessError('No LLM provider configured', { code: 'invalid_config' });
  }

  const targetLanguage = resolveTranslationLanguage(input.targetLanguage);
  // If both Refining and Translation are off (e.g., manual History post-process or invert mode),
  // fall back to Refining with the active prompt preset.
  const effectiveRefine = input.refineEnabled || !input.translateEnabled;

  let refinePrompt = '';
  let promptPresetName: string | undefined;
  if (effectiveRefine) {
    const activePrompt = resolveActivePromptPreset(input.promptsJson, input.activePromptId);
    if (!activePrompt) {
      throw new PostProcessError('No prompt configured', { code: 'invalid_config' });
    }
    refinePrompt = activePrompt.prompt;
    promptPresetName = activePrompt.name;
  }

  const systemPrompt = buildComposedInstructions({
    refineEnabled: effectiveRefine,
    refinePrompt,
    translateEnabled: input.translateEnabled,
    targetLanguage,
  });

  return {
    provider: activeProvider.provider,
    baseUrl: activeProvider.baseUrl || DEFAULT_BASE_URLS[activeProvider.provider],
    apiKey: input.apiKey,
    model: activeProvider.model,
    thinkingLevel: activeProvider.thinkingLevel,
    systemPrompt,
    timeoutSec: input.timeoutSec,
    providerPresetName: activeProvider.name,
    ...(promptPresetName ? { promptPresetName } : {}),
    ...(input.translateEnabled ? { translatedTo: targetLanguage } : {}),
  };
}

function extractApiErrorMessage(body: string, status: number): string {
  const trimmed = body.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown } | string;
        message?: unknown;
      };
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        return `HTTP ${status}: ${parsed.error.trim()}`;
      }
      if (
        typeof parsed.error === 'object' &&
        parsed.error !== null &&
        typeof parsed.error.message === 'string' &&
        parsed.error.message.trim().length > 0
      ) {
        return `HTTP ${status}: ${parsed.error.message.trim()}`;
      }
      if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
        return `HTTP ${status}: ${parsed.message.trim()}`;
      }
    } catch {
      // Non-JSON error body; fall through to raw snippet.
    }
    const snippet = trimmed.slice(0, 200);
    return `HTTP ${status}: ${snippet}`;
  }
  return `HTTP ${status}`;
}

function buildProviderRequest(cfg: PostProcessConfig, rawText: string): HttpRequest {
  switch (cfg.provider) {
    case 'openai':
      return buildOpenAiRequest(cfg, rawText);
    case 'gemini':
      return buildGeminiRequest(cfg, rawText);
    case 'anthropic':
      return buildAnthropicRequest(cfg, rawText);
  }
}

function parseProviderResponse(provider: PostProcessProvider, json: unknown): string {
  switch (provider) {
    case 'openai':
      return parseOpenAiResponse(json);
    case 'gemini':
      return parseGeminiResponse(json);
    case 'anthropic':
      return parseAnthropicResponse(json);
  }
}

function extractSseChunkText(provider: PostProcessProvider, chunk: unknown): string {
  if (typeof chunk !== 'object' || chunk === null) {
    return '';
  }

  const record = chunk as Record<string, unknown>;
  if (record['error'] !== undefined && record['error'] !== null) {
    const errVal = record['error'];
    const msg =
      typeof errVal === 'string'
        ? errVal
        : typeof errVal === 'object' &&
            typeof (errVal as { message?: unknown }).message === 'string'
          ? (errVal as { message: string }).message
          : JSON.stringify(errVal);
    throw new PostProcessError(`Provider stream error: ${msg}`, { code: 'http_error' });
  }

  if (provider === 'openai') {
    const choices = record['choices'];
    if (!Array.isArray(choices) || choices.length === 0) {
      return '';
    }
    const first = choices[0] as {
      delta?: { content?: unknown };
      message?: { content?: unknown };
    };
    const content = first?.delta?.content ?? first?.message?.content;
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'object' && part !== null) {
            const p = part as { type?: unknown; text?: unknown };
            if (p.type === 'text' && typeof p.text === 'string') {
              return p.text;
            }
          }
          return '';
        })
        .join('');
    }
    return '';
  }

  if (provider === 'anthropic') {
    if (record['type'] === 'content_block_delta') {
      const delta = record['delta'] as { type?: unknown; text?: unknown } | undefined;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        return delta.text;
      }
    }
    return '';
  }

  // gemini
  const candidates = record['candidates'];
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return '';
  }
  const first = candidates[0] as { content?: { parts?: unknown } };
  const parts = first?.content?.parts;
  if (!Array.isArray(parts)) {
    return '';
  }
  return parts
    .map((part) => {
      if (typeof part === 'object' && part !== null) {
        const p = part as { text?: unknown; thought?: unknown };
        if (p.thought === true) {
          return '';
        }
        if (typeof p.text === 'string') {
          return p.text;
        }
      }
      return '';
    })
    .join('');
}

function parseProviderSseResponse(provider: PostProcessProvider, body: string): string | null {
  const lines = body.split(/\r?\n/);
  const dataPayloads: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('data:')) {
      dataPayloads.push(trimmed.slice(5).trim());
    }
  }
  if (dataPayloads.length === 0) {
    return null;
  }

  let parsedAny = false;
  let combined = '';
  for (const payload of dataPayloads) {
    if (payload.length === 0 || payload === '[DONE]') {
      continue;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    parsedAny = true;
    combined += extractSseChunkText(provider, chunk);
  }

  if (!parsedAny) {
    return null;
  }

  const trimmed = stripTranscriptionWrapper(combined);
  if (trimmed.length === 0) {
    throw new PostProcessError('Provider returned empty text', { code: 'empty_response' });
  }
  return trimmed;
}

function summarizeUnparseableBody(body: string): string {
  const compact = body.replace(/\s+/g, ' ').trim();
  if (compact.length === 0) {
    return '(empty response body)';
  }
  return compact.length <= 120 ? compact : `${compact.slice(0, 119)}…`;
}

export class PostProcessor {
  constructor(private readonly httpClient: HttpClient) {}

  async process(
    rawText: string,
    config: PostProcessConfig,
    cancellable?: PostProcessCancellable,
  ): Promise<string> {
    if (cancellable?.isCancelled()) {
      throw new PostProcessError('Post-processing cancelled', { code: 'cancelled' });
    }

    if (config.model.trim().length === 0) {
      throw new PostProcessError('Post-processing model must not be empty', {
        code: 'invalid_config',
      });
    }

    const req = buildProviderRequest(config, rawText);

    let response: HttpResponse;
    try {
      response = await this.httpClient.request(
        {
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: JSON.stringify(req.body),
          timeoutSec: config.timeoutSec,
        },
        cancellable,
      );
    } catch (err) {
      if (err instanceof PostProcessError) {
        throw err;
      }
      if (cancellable?.isCancelled()) {
        throw new PostProcessError('Post-processing cancelled', {
          code: 'cancelled',
          cause: err,
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new PostProcessError(`Post-processing request failed: ${message}`, {
        code: 'network_error',
        cause: err,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      throw new PostProcessError(extractApiErrorMessage(response.body, response.status), {
        code: 'http_error',
        status: response.status,
        responseBody: response.body,
      });
    }

    const cleanedBody = response.body.replace(/^\uFEFF/, '').trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanedBody);
    } catch (err) {
      const sseText = parseProviderSseResponse(config.provider, cleanedBody);
      if (sseText !== null) {
        return sseText;
      }
      const snippet = summarizeUnparseableBody(cleanedBody);
      throw new PostProcessError(`Failed to parse provider JSON response: ${snippet}`, {
        code: 'parse_error',
        status: response.status,
        responseBody: response.body,
        cause: err,
      });
    }

    return parseProviderResponse(config.provider, parsed);
  }

  async listModels(
    config: ModelListConfig,
    cancellable?: PostProcessCancellable,
  ): Promise<ModelOption[]> {
    if (cancellable?.isCancelled()) {
      throw new PostProcessError('Model fetch cancelled', { code: 'cancelled' });
    }

    const req = buildListModelsRequest(config);

    let response: HttpResponse;
    try {
      response = await this.httpClient.request(
        {
          url: req.url,
          method: req.method,
          headers: req.headers,
          timeoutSec: config.timeoutSec,
        },
        cancellable,
      );
    } catch (err) {
      if (err instanceof PostProcessError) {
        throw err;
      }
      if (cancellable?.isCancelled()) {
        throw new PostProcessError('Model fetch cancelled', {
          code: 'cancelled',
          cause: err,
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new PostProcessError(`Failed to fetch models: ${message}`, {
        code: 'network_error',
        cause: err,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      throw new PostProcessError(extractApiErrorMessage(response.body, response.status), {
        code: 'http_error',
        status: response.status,
        responseBody: response.body,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch (err) {
      throw new PostProcessError('Failed to parse provider models JSON response', {
        code: 'parse_error',
        status: response.status,
        responseBody: response.body,
        cause: err,
      });
    }

    return parseListModelsResponse(config.provider, parsed);
  }

  async testConnection(
    config: PostProcessConfig,
    cancellable?: PostProcessCancellable,
  ): Promise<TestConnectionResult> {
    const startedAt = Date.now();
    try {
      await this.process(
        'Hello world',
        {
          ...config,
          systemPrompt: config.systemPrompt.trim() || 'Return the transcription as-is.',
        },
        cancellable,
      );
      return {
        ok: true,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
