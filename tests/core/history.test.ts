import { describe, expect, it } from 'vitest';
import { HistoryStore, type HistoryFileAdapter } from '../../src/core/history.js';
import type { HistoryEntry } from '../../src/core/types.js';

class InMemoryHistoryFileAdapter implements HistoryFileAdapter {
  readonly files = new Map<string, string>();
  readonly writeCalls: Array<{ filePath: string; content: string }> = [];
  readonly renameCalls: Array<{ fromPath: string; toPath: string }> = [];

  exists(filePath: string): boolean {
    return this.files.has(filePath);
  }

  readText(filePath: string): string {
    const content = this.files.get(filePath);
    if (content === undefined) {
      throw new Error(`Missing file: ${filePath}`);
    }
    return content;
  }

  writeTextAtomic(filePath: string, content: string): void {
    this.writeCalls.push({ filePath, content });
    this.files.set(filePath, content);
  }

  rename(fromPath: string, toPath: string): void {
    this.renameCalls.push({ fromPath, toPath });
    const content = this.files.get(fromPath);
    if (content === undefined) {
      throw new Error(`Missing source file for rename: ${fromPath}`);
    }
    this.files.set(toPath, content);
    this.files.delete(fromPath);
  }
}

const HISTORY_PATH = '/home/user/.local/share/transcriber/history.json';

function createStore(
  adapter = new InMemoryHistoryFileAdapter(),
  maxEntries?: number,
): { store: HistoryStore; adapter: InMemoryHistoryFileAdapter } {
  const store = new HistoryStore({
    filePath: HISTORY_PATH,
    fileAdapter: adapter,
    maxEntries,
  });
  return { store, adapter };
}

describe('HistoryStore', () => {
  it('returns an empty array when history.json does not exist', () => {
    const { store } = createStore();
    expect(store.load()).toEqual([]);
  });

  it('persists ok, postprocess_failed, and transcription_failed entries newest-first', () => {
    const { store, adapter } = createStore();

    const first = store.add({
      timestamp: '2026-12-04T10:00:00.000Z',
      durationMs: 1800,
      languagePack: 'en',
      detectedLanguage: 'en',
      status: 'ok',
      rawText: 'hello world',
      processedText: 'Hello, world.',
      provider: 'openai',
      thinkingLevel: 'off',
    });

    const second = store.add({
      timestamp: '2026-12-04T10:01:00.000Z',
      durationMs: 2400,
      languagePack: 'fa',
      detectedLanguage: 'fa',
      status: 'postprocess_failed',
      rawText: 'سلام به همه',
      provider: 'gemini',
      thinkingLevel: 'low',
      error: 'Request timed out',
    });

    const third = store.add({
      timestamp: '2026-12-04T10:02:00.000Z',
      durationMs: 900,
      languagePack: 'en',
      status: 'transcription_failed',
      rawText: '',
      error: 'Model inference failed',
      failedAudioPath: '/tmp/failed-clip.wav',
    });

    expect(first.id).toBeTruthy();
    expect(second.id).toBeTruthy();
    expect(third.id).toBeTruthy();
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);

    const { store: reloadedStore } = createStore(adapter);
    const loaded = reloadedStore.load();

    expect(loaded.map((e) => e.id)).toEqual([third.id, second.id, first.id]);
    expect(loaded[0]).toEqual(third);
    expect(loaded[1]).toEqual(second);
    expect(loaded[2]).toEqual(first);
    expect(adapter.writeCalls.length).toBe(3);
  });

  it('enforces maxEntries pruning keeping newest entries', () => {
    const { store, adapter } = createStore(undefined, 2);

    const e1 = store.add({
      timestamp: '2026-12-04T10:00:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'oldest',
    });
    const e2 = store.add({
      timestamp: '2026-12-04T10:01:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'middle',
    });
    const e3 = store.add({
      timestamp: '2026-12-04T10:02:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'newest',
    });

    const loaded = store.load();
    expect(loaded).toHaveLength(2);
    expect(loaded.map((e) => e.id)).toEqual([e3.id, e2.id]);
    expect(loaded.some((e) => e.id === e1.id)).toBe(false);

    const persisted = JSON.parse(adapter.readText(HISTORY_PATH)) as HistoryEntry[];
    expect(persisted.map((e) => e.id)).toEqual([e3.id, e2.id]);
  });

  it('searches rawText, processedText, and error case-insensitively', () => {
    const { store } = createStore();

    const persianRaw = store.add({
      timestamp: '2026-12-04T10:00:00.000Z',
      durationMs: 1200,
      languagePack: 'fa',
      status: 'ok',
      rawText: 'زبان فارسی زیباست',
    });

    const persianProcessed = store.add({
      timestamp: '2026-12-04T10:01:00.000Z',
      durationMs: 1400,
      languagePack: 'fa',
      status: 'ok',
      rawText: 'متن خام',
      processedText: 'ترجمه فارسی دقیق',
    });

    const errored = store.add({
      timestamp: '2026-12-04T10:02:00.000Z',
      durationMs: 1100,
      languagePack: 'en',
      status: 'postprocess_failed',
      rawText: 'hello',
      error: 'HTTP 502 Error from upstream',
    });

    const processedErrorWord = store.add({
      timestamp: '2026-12-04T10:03:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'check text',
      processedText: 'Fixed ERROR handling.',
    });

    const persianMatches = store.search('فارس');
    expect(persianMatches.map((e) => e.id)).toEqual([persianProcessed.id, persianRaw.id]);

    const errorMatches = store.search('error');
    expect(errorMatches.map((e) => e.id)).toEqual([processedErrorWord.id, errored.id]);

    expect(store.search('   ')).toHaveLength(4);
  });

  it('updates, removes, and clears entries while persisting changes', () => {
    const { store, adapter } = createStore();

    const entry = store.add({
      timestamp: '2026-12-04T10:00:00.000Z',
      durationMs: 1500,
      languagePack: 'en',
      status: 'postprocess_failed',
      rawText: 'raw dictation',
      error: 'Network timeout',
    });

    const updated = store.update(entry.id, {
      id: 'attempted-overwrite',
      status: 'ok',
      processedText: 'Raw dictation.',
      error: undefined,
    });

    expect(updated).not.toBeNull();
    expect(updated?.id).toBe(entry.id);
    expect(updated?.status).toBe('ok');
    expect(updated?.processedText).toBe('Raw dictation.');
    expect(updated?.error).toBeUndefined();

    expect(store.update('missing-id', { rawText: 'nope' })).toBeNull();

    const other = store.add({
      timestamp: '2026-12-04T10:01:00.000Z',
      durationMs: 800,
      languagePack: 'en',
      status: 'ok',
      rawText: 'second',
    });

    store.remove(entry.id);
    expect(
      createStore(adapter)
        .store.load()
        .map((e) => e.id),
    ).toEqual([other.id]);

    store.clear();
    expect(createStore(adapter).store.load()).toEqual([]);
    expect(adapter.readText(HISTORY_PATH)).toBe('[]');
  });

  it('backs up corrupt or truncated history.json to history.json.corrupt and recovers to []', () => {
    const adapter = new InMemoryHistoryFileAdapter();
    const corruptPayload = '[{"id":"1","timestamp":"2026-12-04","rawText":"trunc';
    adapter.files.set(HISTORY_PATH, corruptPayload);

    const { store } = createStore(adapter);
    const loaded = store.load();

    expect(loaded).toEqual([]);
    expect(adapter.renameCalls).toEqual([
      { fromPath: HISTORY_PATH, toPath: `${HISTORY_PATH}.corrupt` },
    ]);
    expect(adapter.files.get(`${HISTORY_PATH}.corrupt`)).toBe(corruptPayload);
    expect(adapter.exists(HISTORY_PATH)).toBe(false);
  });

  it('treats non-array JSON in history.json as corrupt and recovers cleanly', () => {
    const adapter = new InMemoryHistoryFileAdapter();
    const badJson = '{"unexpected": true}';
    adapter.files.set(HISTORY_PATH, badJson);

    const { store } = createStore(adapter);
    expect(store.load()).toEqual([]);
    expect(adapter.files.get(`${HISTORY_PATH}.corrupt`)).toBe(badJson);
    expect(adapter.exists(HISTORY_PATH)).toBe(false);
  });

  it('preserves existing persisted entries if add is called before load', () => {
    const adapter = new InMemoryHistoryFileAdapter();
    const { store: firstStore } = createStore(adapter);
    const first = firstStore.add({
      timestamp: '2026-12-04T10:00:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'persisted earlier',
    });

    const { store: secondStore } = createStore(adapter);
    const second = secondStore.add({
      timestamp: '2026-12-04T10:01:00.000Z',
      durationMs: 1000,
      languagePack: 'en',
      status: 'ok',
      rawText: 'added later',
    });

    expect(secondStore.load().map((e) => e.id)).toEqual([second.id, first.id]);
  });
});
