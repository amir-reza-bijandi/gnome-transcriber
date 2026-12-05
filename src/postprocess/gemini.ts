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

type GeminiThinkingConfig =
  { thinkingBudget: number } | { thinkingLevel: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' };

const GEMINI_2_5_BUDGETS: Readonly<Record<Exclude<ThinkingLevel, 'off'>, number>> = {
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 16384,
};

const GEMINI_3_LEVELS: Readonly<
  Record<Exclude<ThinkingLevel, 'off'>, 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH'>
> = {
  minimal: 'MINIMAL',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};

export function buildGeminiThinkingConfig(
  model: string,
  thinkingLevel: ThinkingLevel,
): GeminiThinkingConfig | undefined {
  const normalized = model
    .trim()
    .replace(/^models\//i, '')
    .toLowerCase();

  // Gemini 3+ family uses thinkingLevel for non-off levels and thinkingBudget: 0 for off
  if (/^gemini-([3-9]|\d{2,})(?:\.|-|$)/.test(normalized)) {
    if (thinkingLevel === 'off') {
      return { thinkingBudget: 0 };
    }
    return { thinkingLevel: GEMINI_3_LEVELS[thinkingLevel] };
  }

  // Gemini 2.5 family uses numeric thinkingBudget; gemini-2.5-pro rejects 0 so clamp off to 128
  if (/^gemini-2\.5(?:-|$)/.test(normalized)) {
    if (thinkingLevel === 'off') {
      const isPro = /^gemini-2\.5-pro(?:-|$)/.test(normalized);
      return { thinkingBudget: isPro ? 128 : 0 };
    }
    return { thinkingBudget: GEMINI_2_5_BUDGETS[thinkingLevel] };
  }

  // Other / older Gemini models: omit when off, otherwise fall back to numeric budget
  if (thinkingLevel === 'off') {
    return undefined;
  }
  return { thinkingBudget: GEMINI_2_5_BUDGETS[thinkingLevel] };
}

export function buildGeminiRequest(cfg: PostProcessConfig, text: string): HttpRequest {
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'gemini').replace(/\/v1beta$/i, '');
  const modelId = cfg.model.trim().replace(/^models\//i, '');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const apiKey = cfg.apiKey.trim();
  if (apiKey.length > 0) {
    headers['x-goog-api-key'] = apiKey;
  }

  const body: Record<string, unknown> = {
    contents: [
      {
        role: 'user',
        parts: [{ text: formatTranscriptionUserMessage(text) }],
      },
    ],
    systemInstruction: {
      parts: [{ text: buildPostProcessSystemPrompt(cfg.systemPrompt) }],
    },
  };

  const thinkingConfig = buildGeminiThinkingConfig(modelId, cfg.thinkingLevel);
  if (thinkingConfig !== undefined) {
    body['generationConfig'] = { thinkingConfig };
  }

  return {
    url: `${baseUrl}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
    method: 'POST',
    headers,
    body,
  };
}

export function parseGeminiResponse(json: unknown): string {
  if (typeof json !== 'object' || json === null) {
    throw new PostProcessError('Invalid Gemini response payload', { code: 'parse_error' });
  }

  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new PostProcessError('Gemini response did not include any candidates', {
      code: 'parse_error',
    });
  }

  const first = candidates[0] as { content?: { parts?: unknown } } | undefined;
  const parts = first?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new PostProcessError('Gemini response candidate is missing content parts', {
      code: 'parse_error',
    });
  }

  const text = stripTranscriptionWrapper(
    parts
      .map((part) => {
        if (typeof part === 'object' && part !== null) {
          const record = part as { text?: unknown; thought?: unknown };
          if (record.thought === true) {
            return '';
          }
          if (typeof record.text === 'string') {
            return record.text;
          }
        }
        return '';
      })
      .join(''),
  );

  if (text.length === 0) {
    throw new PostProcessError('Gemini returned empty text', { code: 'empty_response' });
  }
  return text;
}
