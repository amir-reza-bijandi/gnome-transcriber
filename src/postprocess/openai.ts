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
} from './types.js';

export function buildOpenAiRequest(cfg: PostProcessConfig, text: string): HttpRequest {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'openai');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const apiKey = cfg.apiKey.trim();
  if (apiKey.length > 0) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [
    { role: 'system', content: buildPostProcessSystemPrompt(cfg.systemPrompt) },
    { role: 'user', content: formatTranscriptionUserMessage(text) },
  ];

  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    stream: false,
  };

  if (cfg.thinkingLevel !== 'off') {
    body['reasoning_effort'] = cfg.thinkingLevel;
  }

  return {
    url: `${baseUrl}/chat/completions`,
    method: 'POST',
    headers,
    body,
  };
}

export function parseOpenAiResponse(json: unknown): string {
  if (typeof json !== 'object' || json === null) {
    throw new PostProcessError('Invalid OpenAI response payload', { code: 'parse_error' });
  }

  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new PostProcessError('OpenAI response did not include any choices', {
      code: 'parse_error',
    });
  }

  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;

  let extracted = '';
  if (typeof content === 'string') {
    extracted = content;
  } else if (Array.isArray(content)) {
    extracted = content
      .map((part) => {
        if (typeof part === 'object' && part !== null) {
          const record = part as { type?: unknown; text?: unknown };
          if (record.type === 'text' && typeof record.text === 'string') {
            return record.text;
          }
        }
        return '';
      })
      .join('');
  } else {
    throw new PostProcessError('OpenAI response choice is missing message content', {
      code: 'parse_error',
    });
  }

  const trimmed = stripTranscriptionWrapper(extracted);
  if (trimmed.length === 0) {
    throw new PostProcessError('OpenAI returned empty text', { code: 'empty_response' });
  }
  return trimmed;
}
