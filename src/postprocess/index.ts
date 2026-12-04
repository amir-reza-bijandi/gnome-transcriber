import { buildAnthropicRequest, parseAnthropicResponse } from './anthropic.js';
import { filterModels } from './fuzzy.js';
import { buildGeminiRequest, buildGeminiThinkingConfig, parseGeminiResponse } from './gemini.js';
import { buildListModelsRequest, parseListModelsResponse } from './models.js';
import { buildOpenAiRequest, parseOpenAiResponse } from './openai.js';
import {
  addCustomPreset,
  cyclePromptPreset,
  deleteCustomPreset,
  mergePromptPresets,
  parseCustomPresets,
  renameCustomPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
} from './presets.js';
import {
  addProviderPreset,
  cycleProviderPreset,
  deleteProviderPreset,
  ensureProviderPresets,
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
  buildGeminiRequest,
  buildGeminiThinkingConfig,
  buildListModelsRequest,
  buildOpenAiRequest,
  cyclePromptPreset,
  cycleProviderPreset,
  DEFAULT_BASE_URLS,
  DEFAULT_PROMPT_PRESETS,
  deleteCustomPreset,
  deleteProviderPreset,
  ensureProviderPresets,
  filterModels,
  mergePromptPresets,
  normalizeBaseUrl,
  parseAnthropicResponse,
  parseCustomPresets,
  parseGeminiResponse,
  parseListModelsResponse,
  parseOpenAiResponse,
  parseProviderPresets,
  PostProcessError,
  renameCustomPreset,
  renameProviderPreset,
  resolveActiveProviderPreset,
  resolveActiveSystemPrompt,
  updatePresetPrompt,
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
  type PostProcessProvider,
  type PromptPreset,
  type ProviderPreset,
  type TestConnectionResult,
  type ThinkingLevel,
};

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

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch (err) {
      throw new PostProcessError('Failed to parse provider JSON response', {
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
          systemPrompt: config.systemPrompt.trim() || 'Reply with OK.',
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
