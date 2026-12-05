import { describe, expect, it, vi } from 'vitest';
import {
  buildAnthropicRequest,
  buildGeminiRequest,
  buildOpenAiRequest,
  buildPostProcessSystemPrompt,
  DEFAULT_PROMPT_PRESETS,
  formatTranscriptionUserMessage,
  parseAnthropicResponse,
  parseGeminiResponse,
  parseOpenAiResponse,
  PostProcessError,
  PostProcessor,
  stripTranscriptionWrapper,
  type HttpClient,
  type PostProcessConfig,
} from '../../src/postprocess/index.js';
import type { ThinkingLevel } from '../../src/core/types.js';

function makeConfig(overrides: Partial<PostProcessConfig> = {}): PostProcessConfig {
  return {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    model: 'gpt-4o-mini',
    thinkingLevel: 'off',
    systemPrompt: 'Clean up the dictated text.',
    timeoutSec: 30,
    ...overrides,
  };
}

describe('DEFAULT_PROMPT_PRESETS', () => {
  it('provides Clean Dictation, Grammar & Punctuation, and Concise presets', () => {
    const names = DEFAULT_PROMPT_PRESETS.map((p) => p.name);
    expect(names).toEqual(['Clean Dictation', 'Grammar & Punctuation', 'Concise']);
    expect(DEFAULT_PROMPT_PRESETS[0]?.id).toBe('clean-dictation');
    for (const preset of DEFAULT_PROMPT_PRESETS) {
      expect(preset.prompt.trim().length).toBeGreaterThan(20);
      expect(preset.builtIn).toBe(true);
      expect(preset.prompt.toLowerCase()).toContain('never answer questions');
    }
  });
});

describe('prompt framing', () => {
  it('wraps raw transcription in <transcription> tags and prepends anti-answering guard', () => {
    const system = buildPostProcessSystemPrompt('Clean up the dictated text.');
    expect(system).toContain('NOT a conversational assistant');
    expect(system).toContain('never answer questions');
    expect(system).toContain('Clean up the dictated text.');

    const guardOnly = buildPostProcessSystemPrompt('   ');
    expect(guardOnly).toContain('NOT a conversational assistant');
    expect(guardOnly).not.toContain('Instructions:');

    expect(formatTranscriptionUserMessage('Does this follow Adwaita?')).toBe(
      '<transcription>\nDoes this follow Adwaita?\n</transcription>',
    );
  });

  it('strips accidental outer <transcription> tags from model output', () => {
    expect(stripTranscriptionWrapper('<transcription>\nCleaned question?\n</transcription>')).toBe(
      'Cleaned question?',
    );
    expect(stripTranscriptionWrapper('  Plain cleaned text.  ')).toBe('Plain cleaned text.');
  });
});

describe('OpenAI adapter', () => {
  it('omits reasoning_effort when thinkingLevel is off', () => {
    const req = buildOpenAiRequest(makeConfig({ thinkingLevel: 'off' }), 'hello world');
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(req.method).toBe('POST');
    expect(req.headers['Authorization']).toBe('Bearer test-key');
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.body).not.toHaveProperty('reasoning_effort');
    expect(req.body['stream']).toBe(false);
    expect(req.body['model']).toBe('gpt-4o-mini');
    expect(req.body['messages']).toEqual([
      { role: 'system', content: buildPostProcessSystemPrompt('Clean up the dictated text.') },
      { role: 'user', content: formatTranscriptionUserMessage('hello world') },
    ]);
  });

  it.each(['minimal', 'low', 'medium', 'high'] as const)(
    'sets reasoning_effort to %s verbatim',
    (level) => {
      const req = buildOpenAiRequest(makeConfig({ thinkingLevel: level }), 'hello');
      expect(req.body['reasoning_effort']).toBe(level);
    },
  );

  it('omits Authorization header when apiKey is empty (e.g. Ollama)', () => {
    const req = buildOpenAiRequest(
      makeConfig({ baseUrl: 'http://localhost:11434/v1/', apiKey: '' }),
      'hello',
    );
    expect(req.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(req.headers).not.toHaveProperty('Authorization');
  });

  it('parses chat completion response content and strips accidental wrapper tags', () => {
    const text = parseOpenAiResponse({
      choices: [{ message: { content: '  <transcription>Cleaned text.</transcription>  ' } }],
    });
    expect(text).toBe('Cleaned text.');
  });

  it('throws PostProcessError on missing or empty content', () => {
    expect(() => parseOpenAiResponse({ choices: [] })).toThrow(PostProcessError);
    expect(() => parseOpenAiResponse({ choices: [{ message: { content: '   ' } }] })).toThrow(
      PostProcessError,
    );
  });
});

describe('Gemini adapter (Review Focus #3)', () => {
  it('maps gemini-3-flash thinkingLevel high to thinkingLevel HIGH and off to thinkingBudget 0', () => {
    const reqHigh = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-flash',
        thinkingLevel: 'high',
      }),
      'test dictation',
    );
    expect(reqHigh.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent',
    );
    expect(reqHigh.headers['x-goog-api-key']).toBe('test-key');
    expect(reqHigh.body['generationConfig']).toEqual({
      thinkingConfig: { thinkingLevel: 'HIGH' },
    });
    expect(reqHigh.body['systemInstruction']).toEqual({
      parts: [{ text: buildPostProcessSystemPrompt('Clean up the dictated text.') }],
    });
    expect(reqHigh.body['contents']).toEqual([
      {
        role: 'user',
        parts: [{ text: formatTranscriptionUserMessage('test dictation') }],
      },
    ]);

    const reqOff = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3-flash',
        thinkingLevel: 'off',
      }),
      'test dictation',
    );
    expect(reqOff.body['generationConfig']).toEqual({
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  it.each([
    ['minimal', 'MINIMAL'],
    ['low', 'LOW'],
    ['medium', 'MEDIUM'],
    ['high', 'HIGH'],
  ] as const)('maps gemini-3* %s to thinkingLevel %s', (level, expected) => {
    const req = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-3.0-pro-preview',
        thinkingLevel: level,
      }),
      'hi',
    );
    expect(req.body['generationConfig']).toEqual({
      thinkingConfig: { thinkingLevel: expected },
    });
  });

  it.each([
    ['off', 0],
    ['minimal', 512],
    ['low', 1024],
    ['medium', 4096],
    ['high', 16384],
  ] as const)('maps gemini-2.5-flash %s to thinkingBudget %d', (level, expectedBudget) => {
    const req = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash',
        thinkingLevel: level,
      }),
      'hi',
    );
    expect(req.body['generationConfig']).toEqual({
      thinkingConfig: { thinkingBudget: expectedBudget },
    });
  });

  it('clamps gemini-2.5-pro off to thinkingBudget 128 (never 0)', () => {
    const req = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-pro',
        thinkingLevel: 'off',
      }),
      'hi',
    );
    expect(req.body['generationConfig']).toEqual({
      thinkingConfig: { thinkingBudget: 128 },
    });
  });

  it('does not duplicate /v1beta when baseUrl already ends with /v1beta', () => {
    const req = buildGeminiRequest(
      makeConfig({
        provider: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
        model: 'gemini-2.5-flash',
        thinkingLevel: 'low',
      }),
      'hi',
    );
    expect(req.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
  });

  it('parses candidate text parts and skips thought parts', () => {
    const text = parseGeminiResponse({
      candidates: [
        {
          content: {
            parts: [
              { text: 'internal reasoning', thought: true },
              { text: 'Final cleaned sentence.' },
            ],
          },
        },
      ],
    });
    expect(text).toBe('Final cleaned sentence.');
  });
});

describe('Anthropic adapter', () => {
  it('omits thinking when thinkingLevel is off', () => {
    const req = buildAnthropicRequest(
      makeConfig({
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-20250514',
        thinkingLevel: 'off',
      }),
      'raw text',
    );
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers['x-api-key']).toBe('test-key');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.body).not.toHaveProperty('thinking');
    expect(req.body['stream']).toBe(false);
    expect(typeof req.body['max_tokens']).toBe('number');
    expect(req.body['system']).toBe(buildPostProcessSystemPrompt('Clean up the dictated text.'));
    expect(req.body['messages']).toEqual([
      { role: 'user', content: formatTranscriptionUserMessage('raw text') },
    ]);
  });

  it.each([
    ['minimal', 1024],
    ['low', 2048],
    ['medium', 8192],
    ['high', 16384],
  ] as const)(
    'maps %s to thinking.budget_tokens=%d and ensures max_tokens >= budget_tokens + 2048',
    (level: ThinkingLevel, expectedBudget: number) => {
      const req = buildAnthropicRequest(
        makeConfig({
          provider: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-20250514',
          thinkingLevel: level,
        }),
        'raw text',
      );
      expect(req.body['thinking']).toEqual({
        type: 'enabled',
        budget_tokens: expectedBudget,
      });
      expect(req.body['max_tokens'] as number).toBeGreaterThanOrEqual(expectedBudget + 2048);
    },
  );

  it('parses text blocks and ignores thinking blocks', () => {
    const text = parseAnthropicResponse({
      content: [
        { type: 'thinking', thinking: 'hmm...' },
        { type: 'text', text: 'Cleaned output.' },
      ],
    });
    expect(text).toBe('Cleaned output.');
  });
});

describe('PostProcessor', () => {
  it('rejects with structured PostProcessError preserving status and message on non-2xx HTTP status', async () => {
    const client: HttpClient = {
      request: vi.fn().mockResolvedValue({
        status: 429,
        body: JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
      }),
    };
    const processor = new PostProcessor(client);

    await expect(processor.process('hello', makeConfig())).rejects.toMatchObject({
      name: 'PostProcessError',
      code: 'http_error',
      status: 429,
      message: expect.stringContaining('Rate limit exceeded'),
    });
  });

  it('rejects with structured PostProcessError on timeout', async () => {
    const client: HttpClient = {
      request: vi
        .fn()
        .mockRejectedValue(
          new PostProcessError('Request timed out after 30s', { code: 'timeout' }),
        ),
    };
    const processor = new PostProcessor(client);

    await expect(processor.process('hello', makeConfig())).rejects.toMatchObject({
      name: 'PostProcessError',
      code: 'timeout',
      message: expect.stringContaining('timed out'),
    });
  });

  it('processes text end-to-end across providers', async () => {
    const client: HttpClient = {
      request: vi.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: 'Hello, world!' } }],
        }),
      }),
    };
    const processor = new PostProcessor(client);

    const out = await processor.process('hello world', makeConfig());
    expect(out).toBe('Hello, world!');
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('reports ok and latencyMs on testConnection success, and error on failure', async () => {
    const okClient: HttpClient = {
      request: vi.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
        }),
      }),
    };
    const okResult = await new PostProcessor(okClient).testConnection(makeConfig());
    expect(okResult.ok).toBe(true);
    expect(okResult.latencyMs).toBeGreaterThanOrEqual(0);
    expect(okResult.error).toBeUndefined();

    const failClient: HttpClient = {
      request: vi.fn().mockResolvedValue({
        status: 401,
        body: JSON.stringify({ error: { message: 'Invalid API key' } }),
      }),
    };
    const failResult = await new PostProcessor(failClient).testConnection(makeConfig());
    expect(failResult.ok).toBe(false);
    expect(failResult.latencyMs).toBeGreaterThanOrEqual(0);
    expect(failResult.error).toContain('Invalid API key');
  });

  it('falls back to SSE parsing when an OpenAI-compatible proxy streams on 200', async () => {
    const sseBody = [
      'data: {"id":"1","choices":[{"delta":{"role":"assistant"}}]}',
      '',
      'data: {"id":"1","choices":[{"delta":{"content":"Hello, "}}]}',
      '',
      'data: {"id":"1","choices":[{"delta":{"content":"world!"}}]}',
      '',
      'data: [DONE]',
    ].join('\n');

    const client: HttpClient = {
      request: vi.fn().mockResolvedValue({ status: 200, body: sseBody }),
    };
    const out = await new PostProcessor(client).process('hello world', makeConfig());
    expect(out).toBe('Hello, world!');
  });

  it('includes a body snippet when response is neither JSON nor SSE', async () => {
    const client: HttpClient = {
      request: vi.fn().mockResolvedValue({
        status: 200,
        body: '<html><body>Gateway page</body></html>',
      }),
    };
    await expect(new PostProcessor(client).process('hello', makeConfig())).rejects.toMatchObject({
      name: 'PostProcessError',
      code: 'parse_error',
      message: expect.stringContaining('<html><body>Gateway page</body></html>'),
    });
  });
});
