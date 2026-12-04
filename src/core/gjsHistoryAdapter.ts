import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { HistoryStore, type HistoryFileAdapter } from './history.js';

export function getDefaultHistoryPath(): string {
  return GLib.build_filenamev([GLib.get_user_data_dir(), 'transcriber', 'history.json']);
}

export class GjsHistoryFileAdapter implements HistoryFileAdapter {
  exists(filePath: string): boolean {
    return Gio.File.new_for_path(filePath).query_exists(null);
  }

  readText(filePath: string): string {
    const file = Gio.File.new_for_path(filePath);
    const [ok, contents] = file.load_contents(null);
    if (!ok) {
      throw new Error(`Failed to read history file: ${filePath}`);
    }
    return new TextDecoder().decode(contents);
  }

  writeTextAtomic(filePath: string, content: string): void {
    const parentDir = GLib.path_get_dirname(filePath);
    GLib.mkdir_with_parents(parentDir, 0o755);

    const tmpPath = `${filePath}.tmp`;
    const tmpFile = Gio.File.new_for_path(tmpPath);
    const encoded = new TextEncoder().encode(content);

    try {
      tmpFile.replace_contents(encoded, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
      this.rename(tmpPath, filePath);
    } catch (error) {
      try {
        if (tmpFile.query_exists(null)) {
          tmpFile.delete(null);
        }
      } catch {
        // Ignore cleanup failure when aborting atomic write.
      }
      throw error;
    }
  }

  rename(fromPath: string, toPath: string): void {
    const src = Gio.File.new_for_path(fromPath);
    const dst = Gio.File.new_for_path(toPath);
    src.move(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
  }
}

export interface GjsHistoryStoreOptions {
  filePath?: string;
  maxEntries?: number;
}

export function createGjsHistoryStore(options?: GjsHistoryStoreOptions): HistoryStore {
  return new HistoryStore({
    filePath: options?.filePath ?? getDefaultHistoryPath(),
    fileAdapter: new GjsHistoryFileAdapter(),
    maxEntries: options?.maxEntries,
  });
}
