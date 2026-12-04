import type { HistoryEntry, HistoryStatus } from './types.js';

export const DEFAULT_MAX_HISTORY_ENTRIES = 200;

const VALID_HISTORY_STATUSES: ReadonlySet<HistoryStatus> = new Set([
  'ok',
  'postprocess_failed',
  'transcription_failed',
]);

export interface HistoryFileAdapter {
  exists(filePath: string): boolean;
  readText(filePath: string): string;
  writeTextAtomic(filePath: string, content: string): void;
  rename(fromPath: string, toPath: string): void;
}

export interface HistoryStoreOptions {
  filePath: string;
  fileAdapter: HistoryFileAdapter;
  maxEntries?: number;
}

let fallbackIdCounter = 0;

function generateEntryId(): string {
  const maybeCrypto = Reflect.get(globalThis, 'crypto') as
    { randomUUID?: () => string } | undefined;
  if (maybeCrypto && typeof maybeCrypto.randomUUID === 'function') {
    return maybeCrypto.randomUUID();
  }

  fallbackIdCounter = (fallbackIdCounter + 1) >>> 0;
  const randomPart = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}-${randomPart}`;
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.timestamp === 'string' &&
    typeof record.durationMs === 'number' &&
    Number.isFinite(record.durationMs) &&
    typeof record.languagePack === 'string' &&
    typeof record.status === 'string' &&
    VALID_HISTORY_STATUSES.has(record.status as HistoryStatus) &&
    typeof record.rawText === 'string'
  );
}

function cloneEntry(entry: HistoryEntry): HistoryEntry {
  return { ...entry };
}

/**
 * Persistent newest-first transcription history store backed by an atomic file adapter.
 */
export class HistoryStore {
  private readonly filePath: string;
  private readonly fileAdapter: HistoryFileAdapter;
  private readonly maxEntries: number;
  private entries: HistoryEntry[] = [];
  private loaded = false;

  constructor(options: HistoryStoreOptions) {
    this.filePath = options.filePath;
    this.fileAdapter = options.fileAdapter;
    const max = options.maxEntries ?? DEFAULT_MAX_HISTORY_ENTRIES;
    this.maxEntries =
      Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_MAX_HISTORY_ENTRIES;
  }

  load(): HistoryEntry[] {
    if (!this.fileAdapter.exists(this.filePath)) {
      this.entries = [];
      this.loaded = true;
      return [];
    }

    try {
      const raw = this.fileAdapter.readText(this.filePath);
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.some((item) => !isHistoryEntry(item))) {
        this.backupCorruptFile();
        this.entries = [];
        this.loaded = true;
        return [];
      }

      this.entries = parsed.slice(0, this.maxEntries).map(cloneEntry);
      this.loaded = true;
      return this.entries.map(cloneEntry);
    } catch {
      this.backupCorruptFile();
      this.entries = [];
      this.loaded = true;
      return [];
    }
  }

  add(entry: Omit<HistoryEntry, 'id'>): HistoryEntry {
    this.ensureLoaded();

    const created: HistoryEntry = {
      ...entry,
      id: generateEntryId(),
    };

    this.entries = [created, ...this.entries].slice(0, this.maxEntries);
    this.save();
    return cloneEntry(created);
  }

  update(id: string, patch: Partial<HistoryEntry>): HistoryEntry | null {
    this.ensureLoaded();

    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) {
      return null;
    }

    const existing = this.entries[index]!;
    const updated: HistoryEntry = {
      ...existing,
      ...patch,
      id: existing.id,
    };

    this.entries[index] = updated;
    this.save();
    return cloneEntry(updated);
  }

  search(query: string): HistoryEntry[] {
    this.ensureLoaded();

    const needle = query.trim().toLowerCase();
    if (needle.length === 0) {
      return this.entries.map(cloneEntry);
    }

    return this.entries
      .filter((entry) => {
        if (entry.rawText.toLowerCase().includes(needle)) {
          return true;
        }
        if (entry.processedText?.toLowerCase().includes(needle)) {
          return true;
        }
        if (entry.error?.toLowerCase().includes(needle)) {
          return true;
        }
        return false;
      })
      .map(cloneEntry);
  }

  remove(id: string): void {
    this.ensureLoaded();

    const next = this.entries.filter((entry) => entry.id !== id);
    if (next.length === this.entries.length) {
      return;
    }

    this.entries = next;
    this.save();
  }

  clear(): void {
    this.entries = [];
    this.loaded = true;
    this.save();
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.load();
    }
  }

  private save(): void {
    this.fileAdapter.writeTextAtomic(this.filePath, JSON.stringify(this.entries, null, 2));
  }

  private backupCorruptFile(): void {
    try {
      if (this.fileAdapter.exists(this.filePath)) {
        this.fileAdapter.rename(this.filePath, `${this.filePath}.corrupt`);
      }
    } catch {
      // Never throw while recovering from corrupt history storage.
    }
  }
}
