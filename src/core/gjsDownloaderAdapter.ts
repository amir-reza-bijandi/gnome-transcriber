import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {
  DownloadCancelledError,
  ModelDownloadError,
  ModelDownloader,
  type FileStore,
  type HttpTransport,
} from './downloader.js';
import type { DownloadCancellable } from './types.js';

const READ_CHUNK_BYTES = 64 * 1024;

export function getDefaultModelsDir(): string {
  return GLib.build_filenamev([GLib.get_user_data_dir(), 'transcriber', 'models']);
}

export function wrapGioCancellable(gioCancellable: Gio.Cancellable): DownloadCancellable {
  return {
    isCancelled: () => gioCancellable.is_cancelled(),
    onCancel: (listener: () => void) => {
      const id = gioCancellable.connect(listener);
      return () => {
        gioCancellable.disconnect(id);
      };
    },
  };
}

function toGioCancellable(cancellable?: DownloadCancellable): {
  gioCancellable: Gio.Cancellable;
  cleanup: () => void;
} {
  const gioCancellable = new Gio.Cancellable();
  if (cancellable?.isCancelled()) {
    gioCancellable.cancel();
    return { gioCancellable, cleanup: () => {} };
  }

  const cleanup =
    cancellable?.onCancel?.(() => {
      gioCancellable.cancel();
    }) ?? (() => {});

  return { gioCancellable, cleanup };
}

function readBytesAsync(
  stream: Gio.InputStream,
  count: number,
  cancellable: Gio.Cancellable,
): Promise<GLib.Bytes> {
  return new Promise((resolve, reject) => {
    stream.read_bytes_async(count, GLib.PRIORITY_DEFAULT, cancellable, (_src, res) => {
      try {
        resolve(stream.read_bytes_finish(res));
      } catch (err) {
        reject(err);
      }
    });
  });
}

function writeBytesOnceAsync(
  stream: Gio.OutputStream,
  bytes: Uint8Array,
  cancellable: Gio.Cancellable,
): Promise<number> {
  return new Promise((resolve, reject) => {
    stream.write_bytes_async(
      new GLib.Bytes(bytes),
      GLib.PRIORITY_DEFAULT,
      cancellable,
      (_src, res) => {
        try {
          resolve(stream.write_bytes_finish(res));
        } catch (err) {
          reject(err);
        }
      },
    );
  });
}

async function writeAllAsync(
  stream: Gio.OutputStream,
  bytes: Uint8Array,
  cancellable: Gio.Cancellable,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    if (cancellable.is_cancelled()) {
      throw new DownloadCancelledError();
    }
    const slice = offset === 0 ? bytes : bytes.subarray(offset);
    const written = await writeBytesOnceAsync(stream, slice, cancellable);
    if (written <= 0) {
      throw new ModelDownloadError('Short write returned 0 bytes while saving model archive');
    }
    offset += written;
  }
}

function sendSoupRequestAsync(
  session: Soup.Session,
  message: Soup.Message,
  cancellable: Gio.Cancellable,
): Promise<Gio.InputStream> {
  return new Promise((resolve, reject) => {
    const soupCancellable = cancellable as unknown as Parameters<Soup.Session['send_async']>[2];
    session.send_async(message, GLib.PRIORITY_DEFAULT, soupCancellable, (_src, res) => {
      try {
        resolve(session.send_finish(res) as unknown as Gio.InputStream);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function spliceStreamAsync(
  outStream: Gio.OutputStream,
  inStream: Gio.InputStream,
  cancellable: Gio.Cancellable,
): Promise<number> {
  return new Promise((resolve, reject) => {
    outStream.splice_async(
      inStream,
      Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET,
      GLib.PRIORITY_DEFAULT,
      cancellable,
      (_src, res) => {
        try {
          resolve(outStream.splice_finish(res));
        } catch (err) {
          reject(err);
        }
      },
    );
  });
}

export class GjsHttpTransport implements HttpTransport {
  private readonly session: Soup.Session;

  constructor(session?: Soup.Session) {
    this.session = session ?? new Soup.Session();
  }

  async download(
    url: string,
    destPath: string,
    onProgress?: (bytesDownloaded: number, totalBytes: number) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    const { gioCancellable, cleanup } = toGioCancellable(cancellable);

    try {
      const message = Soup.Message.new('GET', url);
      const inputStream = await sendSoupRequestAsync(this.session, message, gioCancellable);

      const status = message.get_status();
      if (status < 200 || status >= 300) {
        try {
          inputStream.close(null);
        } catch {
          // Ignore close error on failed HTTP response.
        }
        throw new ModelDownloadError(`HTTP ${status} while downloading ${url}`);
      }

      const contentLength = message.get_response_headers().get_content_length();
      const destFile = Gio.File.new_for_path(destPath);
      const outputStream = destFile.replace(
        null,
        false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        gioCancellable,
      );

      let bytesDownloaded = 0;
      try {
        while (true) {
          if (gioCancellable.is_cancelled() || cancellable?.isCancelled()) {
            throw new DownloadCancelledError();
          }

          const chunk = await readBytesAsync(inputStream, READ_CHUNK_BYTES, gioCancellable);
          const data = chunk.get_data();
          if (!data || data.length === 0) {
            break;
          }

          await writeAllAsync(outputStream, data, gioCancellable);
          bytesDownloaded += data.length;
          onProgress?.(bytesDownloaded, contentLength > 0 ? contentLength : 0);
        }
      } finally {
        try {
          outputStream.close(null);
        } catch {
          // Ignore close error during cleanup.
        }
        try {
          inputStream.close(null);
        } catch {
          // Ignore close error during cleanup.
        }
      }
    } catch (error) {
      if (
        error instanceof DownloadCancelledError ||
        gioCancellable.is_cancelled() ||
        cancellable?.isCancelled()
      ) {
        throw new DownloadCancelledError();
      }
      if (error instanceof ModelDownloadError) {
        throw error;
      }
      throw new ModelDownloadError(`Failed to download ${url}: ${String(error)}`, error);
    } finally {
      cleanup();
    }
  }
}

export class GjsFileStore implements FileStore {
  ensureDir(dirPath: string): void {
    GLib.mkdir_with_parents(dirPath, 0o755);
  }

  exists(filePath: string): boolean {
    return Gio.File.new_for_path(filePath).query_exists(null);
  }

  listFiles(dirPath: string): string[] {
    const dir = Gio.File.new_for_path(dirPath);
    if (!dir.query_exists(null)) {
      return [];
    }

    const names: string[] = [];
    const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);

    try {
      let info = enumerator.next_file(null);
      while (info !== null) {
        names.push(info.get_name());
        info = enumerator.next_file(null);
      }
    } finally {
      enumerator.close(null);
    }

    return names;
  }

  remove(filePath: string): void {
    const file = Gio.File.new_for_path(filePath);
    if (file.query_exists(null)) {
      file.delete(null);
    }
  }

  rename(fromPath: string, toPath: string): void {
    const src = Gio.File.new_for_path(fromPath);
    const dst = Gio.File.new_for_path(toPath);
    src.move(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
  }

  async gunzip(
    srcPath: string,
    destPath: string,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    const { gioCancellable, cleanup } = toGioCancellable(cancellable);

    try {
      const srcFile = Gio.File.new_for_path(srcPath);
      const dstFile = Gio.File.new_for_path(destPath);

      const fileInput = srcFile.read(gioCancellable);
      const decompressor = new Gio.ZlibDecompressor({
        format: Gio.ZlibCompressorFormat.GZIP,
      });
      const converterInput = new Gio.ConverterInputStream({
        base_stream: fileInput,
        converter: decompressor,
      });
      const fileOutput = dstFile.replace(
        null,
        false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        gioCancellable,
      );

      await spliceStreamAsync(fileOutput, converterInput, gioCancellable);
    } catch (error) {
      if (
        error instanceof DownloadCancelledError ||
        gioCancellable.is_cancelled() ||
        cancellable?.isCancelled()
      ) {
        throw new DownloadCancelledError();
      }
      throw new ModelDownloadError(`Failed to decompress ${srcPath}: ${String(error)}`, error);
    } finally {
      cleanup();
    }
  }

  async sha256(filePath: string): Promise<string> {
    const file = Gio.File.new_for_path(filePath);
    const [ok, contents] = file.load_contents(null);
    if (!ok) {
      throw new ModelDownloadError(`Failed to read ${filePath} for checksum verification`);
    }
    const checksum = new GLib.Checksum(GLib.ChecksumType.SHA256);
    checksum.update(contents);
    return checksum.get_string();
  }
}

export function createGjsModelDownloader(modelsDir = getDefaultModelsDir()): ModelDownloader {
  return new ModelDownloader({
    modelsDir,
    transport: new GjsHttpTransport(),
    fileStore: new GjsFileStore(),
  });
}
