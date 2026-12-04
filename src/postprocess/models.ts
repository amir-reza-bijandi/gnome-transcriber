import {
  normalizeBaseUrl,
  PostProcessError,
  type ListModelsHttpRequest,
  type ModelListConfig,
  type ModelOption,
  type PostProcessProvider,
} from './types.js';

const ANTHROPIC_VERSION = '2023-06-01';

export function buildListModelsRequest(cfg: ModelListConfig): ListModelsHttpRequest {
  const apiKey = cfg.apiKey.trim();
  const headers: Record<string, string> = {};

  switch (cfg.provider) {
    case 'openai': {
      const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'openai');
      if (apiKey.length > 0) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }
      return {
        url: `${baseUrl}/models`,
        method: 'GET',
        headers,
      };
    }
    case 'gemini': {
      const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'gemini').replace(/\/v1beta$/i, '');
      if (apiKey.length > 0) {
        headers['x-goog-api-key'] = apiKey;
      }
      return {
        url: `${baseUrl}/v1beta/models`,
        method: 'GET',
        headers,
      };
    }
    case 'anthropic': {
      const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'anthropic').replace(/\/v1$/i, '');
      headers['anthropic-version'] = ANTHROPIC_VERSION;
      if (apiKey.length > 0) {
        headers['x-api-key'] = apiKey;
      }
      return {
        url: `${baseUrl}/v1/models`,
        method: 'GET',
        headers,
      };
    }
  }
}

function finalizeModels(entries: ModelOption[]): ModelOption[] {
  const byId = new Map<string, ModelOption>();
  for (const entry of entries) {
    const id = entry.id.trim();
    if (id.length === 0) {
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      byId.set(
        id,
        entry.label && entry.label.trim().length > 0 ? { id, label: entry.label.trim() } : { id },
      );
    } else if (!existing.label && entry.label && entry.label.trim().length > 0) {
      byId.set(id, { id, label: entry.label.trim() });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function parseListModelsResponse(
  provider: PostProcessProvider,
  json: unknown,
): ModelOption[] {
  if (typeof json !== 'object' || json === null) {
    throw new PostProcessError('Invalid models response payload', { code: 'parse_error' });
  }

  switch (provider) {
    case 'openai': {
      const data = (json as { data?: unknown }).data;
      if (!Array.isArray(data)) {
        throw new PostProcessError('OpenAI models response is missing data array', {
          code: 'parse_error',
        });
      }
      const models: ModelOption[] = [];
      for (const item of data) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as { id?: unknown; name?: unknown };
          if (typeof rec.id === 'string' && rec.id.trim().length > 0) {
            const label =
              typeof rec.name === 'string' && rec.name.trim().length > 0
                ? rec.name.trim()
                : undefined;
            models.push(label ? { id: rec.id, label } : { id: rec.id });
          }
        }
      }
      return finalizeModels(models);
    }
    case 'gemini': {
      const rawModels = (json as { models?: unknown }).models;
      if (!Array.isArray(rawModels)) {
        throw new PostProcessError('Gemini models response is missing models array', {
          code: 'parse_error',
        });
      }
      const models: ModelOption[] = [];
      for (const item of rawModels) {
        if (typeof item !== 'object' || item === null) {
          continue;
        }
        const rec = item as {
          name?: unknown;
          displayName?: unknown;
          supportedGenerationMethods?: unknown;
        };
        if (Array.isArray(rec.supportedGenerationMethods)) {
          if (!rec.supportedGenerationMethods.includes('generateContent')) {
            continue;
          }
        }
        if (typeof rec.name === 'string' && rec.name.trim().length > 0) {
          const id = rec.name.trim().replace(/^models\//i, '');
          const label =
            typeof rec.displayName === 'string' && rec.displayName.trim().length > 0
              ? rec.displayName.trim()
              : undefined;
          models.push(label ? { id, label } : { id });
        }
      }
      return finalizeModels(models);
    }
    case 'anthropic': {
      const data = (json as { data?: unknown }).data;
      if (!Array.isArray(data)) {
        throw new PostProcessError('Anthropic models response is missing data array', {
          code: 'parse_error',
        });
      }
      const models: ModelOption[] = [];
      for (const item of data) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as { id?: unknown; display_name?: unknown };
          if (typeof rec.id === 'string' && rec.id.trim().length > 0) {
            const label =
              typeof rec.display_name === 'string' && rec.display_name.trim().length > 0
                ? rec.display_name.trim()
                : undefined;
            models.push(label ? { id: rec.id, label } : { id: rec.id });
          }
        }
      }
      return finalizeModels(models);
    }
  }
}
