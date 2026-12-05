import {
  buildPostProcessSystemPrompt,
  formatTranscriptionUserMessage,
  stripTranscriptionWrapper,
} from './promptFraming.js';
import {
  normalizeBaseUrl,
  PostProcessError,
  type HttpRequest,
  type PostProcessConfig,
  type ThinkingLevel,
} from './types.js';

const ANTHROPIC_VERSION = '2023-06-01';
const BASE_MAX_TOKENS = 4096;
const MIN_OUTPUT_HEADROOM = 2048;

const ANTHROPIC_THINKING_BUDGETS: Readonly<Record<Exclude<ThinkingLevel, 'off'>, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};

export function buildAnthropicRequest(cfg: PostProcessConfig, text: string): HttpRequest {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'anthropic').replace(/\/v1$/i, '');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  const apiKey = cfg.apiKey.trim();
  if (apiKey.length > 0) {
    headers['x-api-key'] = apiKey;
  }

  const body: Record<string, unknown> = {
    model: cfg.model,
    max_tokens: BASE_MAX_TOKENS,
    system: buildPostProcessSystemPrompt(cfg.systemPrompt),
    messages: [{ role: 'user', content: formatTranscriptionUserMessage(text) }],
    stream: false,
  };

  if (cfg.thinkingLevel !== 'off') {
    const budgetTokens = ANTHROPIC_THINKING_BUDGETS[cfg.thinkingLevel];
    body['thinking'] = {
      type: 'enabled',
      budget_tokens: budgetTokens,
    };
    body['max_tokens'] = Math.max(BASE_MAX_TOKENS, budgetTokens + MIN_OUTPUT_HEADROOM);
  }

  return {
    url: `${baseUrl}/v1/messages`,
    method: 'POST',
    headers,
    body,
  };
}

export function parseAnthropicResponse(json: unknown): string {
  if (typeof json !== 'object' || json === null) {
    throw new PostProcessError('Invalid Anthropic response payload', { code: 'parse_error' });
  }

  const content = (json as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    throw new PostProcessError('Anthropic response is missing content blocks', {
      code: 'parse_error',
    });
  }

  const text = stripTranscriptionWrapper(
    content
      .map((block) => {
        if (typeof block === 'object' && block !== null) {
          const record = block as { type?: unknown; text?: unknown };
          if (record.type === 'text' && typeof record.text === 'string') {
            return record.text;
          }
        }
        return '';
      })
      .join(''),
  );

  if (text.length === 0) {
    throw new PostProcessError('Anthropic returned empty text', { code: 'empty_response' });
  }
  return text;
}
