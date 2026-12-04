import { describe, expect, it } from 'vitest';
import {
  buildListModelsRequest,
  parseListModelsResponse,
  PostProcessError,
  PostProcessor,
  type HttpClient,
} from '../../src/postprocess/index.js';

describe('buildListModelsRequest', () => {
  it('builds OpenAI-compatible GET /models request with Bearer header', () => {
    const req = buildListModelsRequest({
      provider: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1/',
      apiKey: 'sk-test',
      timeoutSec: 20,
    });
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://openrouter.ai/api/v1/models');
    expect(req.headers['Authorization']).toBe('Bearer sk-test');
  });

  it('omits Authorization header when OpenAI apiKey is empty', () => {
    const req = buildListModelsRequest({
      provider: 'openai',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '   ',
      timeoutSec: 20,
    });
    expect(req.headers['Authorization']).toBeUndefined();
  });

  it('builds Gemini GET /v1beta/models request normalizing trailing /v1beta', () => {
    const req = buildListModelsRequest({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'gm-key',
      timeoutSec: 20,
    });
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(req.headers['x-goog-api-key']).toBe('gm-key');
  });

  it('builds Anthropic GET /v1/models request normalizing trailing /v1', () => {
    const req = buildListModelsRequest({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1/',
      apiKey: 'ant-key',
      timeoutSec: 20,
    });
    expect(req.method).toBe('GET');
    expect(req.url).toBe('https://api.anthropic.com/v1/models');
    expect(req.headers['x-api-key']).toBe('ant-key');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
  });
});

describe('parseListModelsResponse', () => {
  it('parses, deduplicates, and sorts OpenAI models', () => {
    const models = parseListModelsResponse('openai', {
      data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }, { id: 'gpt-4o-mini' }, { id: '' }],
    });
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-4o-mini']);
  });

  it('parses Gemini models, strips models/ prefix, and filters for generateContent', () => {
    const models = parseListModelsResponse('gemini', {
      models: [
        {
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          supportedGenerationMethods: ['generateContent', 'countTokens'],
        },
        {
          name: 'models/text-embedding-004',
          displayName: 'Embedding',
          supportedGenerationMethods: ['embedContent'],
        },
        {
          name: 'models/gemini-2.0-flash',
          displayName: 'Gemini 2.0 Flash',
        },
      ],
    });
    expect(models).toEqual([
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    ]);
  });

  it('parses Anthropic models with display_name labels', () => {
    const models = parseListModelsResponse('anthropic', {
      data: [
        { id: 'claude-3-7-sonnet-20250219', display_name: 'Claude 3.7 Sonnet' },
        { id: 'claude-3-5-haiku-20241022', display_name: 'Claude 3.5 Haiku' },
      ],
    });
    expect(models).toEqual([
      { id: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku' },
      { id: 'claude-3-7-sonnet-20250219', label: 'Claude 3.7 Sonnet' },
    ]);
  });

  it('throws PostProcessError(parse_error) on malformed payload', () => {
    expect(() => parseListModelsResponse('openai', { unexpected: true })).toThrowError(
      PostProcessError,
    );
  });
});

describe('PostProcessor.listModels', () => {
  it('fetches and returns parsed models via HttpClient', async () => {
    let capturedMethod = '';
    let capturedBody: string | undefined = 'sentinel';
    const client: HttpClient = {
      request: async (req) => {
        capturedMethod = req.method;
        capturedBody = req.body;
        return {
          status: 200,
          body: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }),
        };
      },
    };
    const processor = new PostProcessor(client);
    const models = await processor.listModels({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      timeoutSec: 15,
    });
    expect(capturedMethod).toBe('GET');
    expect(capturedBody).toBeUndefined();
    expect(models).toEqual([{ id: 'gpt-4o-mini' }]);
  });

  it('throws http_error on non-2xx responses', async () => {
    const client: HttpClient = {
      request: async () => ({
        status: 401,
        body: JSON.stringify({ error: { message: 'Invalid API key' } }),
      }),
    };
    const processor = new PostProcessor(client);
    await expect(
      processor.listModels({
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'bad',
        timeoutSec: 15,
      }),
    ).rejects.toMatchObject({ code: 'http_error', status: 401 });
  });

  it('throws cancelled immediately if cancellable is already cancelled', async () => {
    const client: HttpClient = {
      request: async () => ({ status: 200, body: '{}' }),
    };
    const processor = new PostProcessor(client);
    await expect(
      processor.listModels(
        {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
          timeoutSec: 15,
        },
        { isCancelled: () => true },
      ),
    ).rejects.toMatchObject({ code: 'cancelled' });
  });
});
