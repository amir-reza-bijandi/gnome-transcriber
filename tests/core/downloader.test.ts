import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { SILERO_VAD_META, TINYLID_META, getLanguagePackById } from '../../src/core/catalog.js';
import {
  DownloadCancelledError,
  ModelDownloadError,
  ModelDownloader,
  type FileStore,
  type HttpTransport,
} from '../../src/core/downloader.js';
import type { DownloadCancellable, DownloadProgress } from '../../src/core/types.js';

class InMemoryFileStore implements FileStore {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();

  ensureDir(dirPath: string): void {
    this.dirs.add(dirPath);
  }

  exists(filePath: string): boolean {
    return this.files.has(filePath);
  }

  listFiles(dirPath: string): string[] {
    const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
    const names: string[] = [];
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        if (!rest.includes('/')) {
          names.push(rest);
        }
      }
    }
    return names;
  }

  remove(filePath: string): void {
    this.files.delete(filePath);
  }

  rename(fromPath: string, toPath: string): void {
    const data = this.files.get(fromPath);
    if (!data) {
      throw new Error(`Cannot rename missing file: ${fromPath}`);
    }
    this.files.set(toPath, data);
    this.files.delete(fromPath);
  }

  async gunzip(
    srcPath: string,
    destPath: string,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    if (cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }
    const compressed = this.files.get(srcPath);
    if (!compressed) {
      throw new Error(`Missing archive: ${srcPath}`);
    }
    const plain = gunzipSync(compressed);
    this.files.set(destPath, new Uint8Array(plain));
  }

  async sha256(filePath: string): Promise<string> {
    const data = this.files.get(filePath);
    if (!data) {
      throw new Error(`Missing file for sha256: ${filePath}`);
    }
    return createHash('sha256').update(data).digest('hex');
  }
}

class FakeHttpTransport implements HttpTransport {
  readonly requestedUrls: string[] = [];
  private readonly payloads = new Map<string, Uint8Array>();
  private readonly errors = new Map<string, Error>();
  private cancelAfterWrite = false;

  constructor(private readonly fs: InMemoryFileStore) {}

  setPayload(url: string, rawBytes: Uint8Array): void {
    this.payloads.set(url, new Uint8Array(gzipSync(rawBytes)));
  }

  setError(url: string, error: Error): void {
    this.errors.set(url, error);
  }

  setCancelAfterWrite(value: boolean): void {
    this.cancelAfterWrite = value;
  }

  async download(
    url: string,
    destPath: string,
    onProgress?: (bytesDownloaded: number, totalBytes: number) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    this.requestedUrls.push(url);

    if (cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }

    const err = this.errors.get(url);
    if (err) {
      // Simulate partial write before failing
      this.fs.files.set(destPath, new Uint8Array([1, 2, 3]));
      throw err;
    }

    const payload = this.payloads.get(url);
    if (!payload) {
      throw new ModelDownloadError(`Unexpected URL: ${url}`);
    }

    const midpoint = Math.floor(payload.length / 2);
    onProgress?.(midpoint, payload.length);
    this.fs.files.set(destPath, payload);

    if (this.cancelAfterWrite || cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }

    onProgress?.(payload.length, payload.length);
  }
}

describe('ModelDownloader', () => {
  const modelsDir = '/data/transcriber/models';

  it('automatically downloads silero_vad.onnx.gz first when VAD is missing, decompresses both, and cleans up .part files', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;

    const vadContent = new TextEncoder().encode('fake-silero-vad-onnx-bytes');
    const packContent = new TextEncoder().encode('fake-en-fa-tzf-bytes');
    transport.setPayload(SILERO_VAD_META.url, vadContent);
    transport.setPayload(enFa.url, packContent);

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });
    expect(downloader.isVadInstalled()).toBe(false);
    expect(downloader.getInstalledPacks()).toEqual([]);

    const progressEvents: DownloadProgress[] = [];
    await downloader.downloadPack('en-fa', (p) => progressEvents.push(p));

    // VAD must be fetched strictly before the language pack
    expect(transport.requestedUrls).toEqual([SILERO_VAD_META.url, enFa.url]);

    // Both files decompressed to final destinations
    expect(downloader.isVadInstalled()).toBe(true);
    expect(downloader.getInstalledPacks()).toEqual(['en-fa']);
    expect(fs.files.get(`${modelsDir}/silero_vad.onnx`)).toEqual(vadContent);
    expect(fs.files.get(`${modelsDir}/en-fa.tzf`)).toEqual(packContent);

    // No .part or .gz files left behind
    const leftoverFiles = fs.listFiles(modelsDir);
    expect(leftoverFiles.sort()).toEqual(['en-fa.tzf', 'silero_vad.onnx']);
    expect(leftoverFiles.some((name) => name.endsWith('.part') || name.endsWith('.gz'))).toBe(
      false,
    );

    // Progress reported for both assets
    expect(progressEvents.some((e) => e.assetId === 'silero_vad')).toBe(true);
    expect(progressEvents.some((e) => e.assetId === 'en-fa')).toBe(true);
  });

  it('skips downloading silero_vad.onnx.gz when VAD is already installed', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;

    fs.files.set(`${modelsDir}/silero_vad.onnx`, new Uint8Array([9, 9, 9]));
    transport.setPayload(enFa.url, new TextEncoder().encode('pack-bytes'));

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });
    expect(downloader.isVadInstalled()).toBe(true);

    await downloader.downloadPack('en-fa');
    expect(transport.requestedUrls).toEqual([enFa.url]);
    expect(downloader.getInstalledPacks()).toEqual(['en-fa']);
  });

  it('removes .part temp files and does not mark pack installed on failed download', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;

    fs.files.set(`${modelsDir}/silero_vad.onnx`, new Uint8Array([1]));
    transport.setError(enFa.url, new ModelDownloadError('HTTP 503 Service Unavailable'));

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });

    await expect(downloader.downloadPack('en-fa')).rejects.toThrow('HTTP 503');
    expect(downloader.getInstalledPacks()).toEqual([]);
    expect(fs.listFiles(modelsDir)).toEqual(['silero_vad.onnx']);
  });

  it('removes .part temp files and does not mark pack installed when cancelled', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;

    fs.files.set(`${modelsDir}/silero_vad.onnx`, new Uint8Array([1]));
    transport.setPayload(enFa.url, new TextEncoder().encode('pack-bytes'));
    transport.setCancelAfterWrite(true);

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });

    await expect(
      downloader.downloadPack('en-fa', undefined, { isCancelled: () => false }),
    ).rejects.toBeInstanceOf(DownloadCancelledError);

    expect(downloader.getInstalledPacks()).toEqual([]);
    expect(fs.listFiles(modelsDir)).toEqual(['silero_vad.onnx']);
  });

  it('downloads and detects tinylid.bin cleanly', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const lidContent = new TextEncoder().encode('fake-tinylid-bin');
    transport.setPayload(TINYLID_META.url, lidContent);

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });
    expect(downloader.isTinylidInstalled()).toBe(false);

    await downloader.downloadTinylid();

    expect(downloader.isTinylidInstalled()).toBe(true);
    expect(fs.files.get(`${modelsDir}/tinylid.bin`)).toEqual(lidContent);
    expect(fs.listFiles(modelsDir)).toEqual(['tinylid.bin']);
  });

  it('deletes an installed language pack without affecting VAD or other packs', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);

    fs.files.set(`${modelsDir}/silero_vad.onnx`, new Uint8Array([1]));
    fs.files.set(`${modelsDir}/en-fa.tzf`, new Uint8Array([2]));
    fs.files.set(`${modelsDir}/en-ru-uk.tzf`, new Uint8Array([3]));

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });
    expect(downloader.getInstalledPacks().sort()).toEqual(['en-fa', 'en-ru-uk']);

    await downloader.deletePack('en-fa');

    expect(downloader.getInstalledPacks()).toEqual(['en-ru-uk']);
    expect(downloader.isVadInstalled()).toBe(true);
  });

  it('aborts pack download and cleans up if automatic silero_vad download fails', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;

    transport.setError(SILERO_VAD_META.url, new ModelDownloadError('HTTP 502 Bad Gateway'));
    transport.setPayload(enFa.url, new TextEncoder().encode('pack-bytes'));

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });

    await expect(downloader.downloadPack('en-fa')).rejects.toThrow('HTTP 502');
    expect(transport.requestedUrls).toEqual([SILERO_VAD_META.url]);
    expect(downloader.isVadInstalled()).toBe(false);
    expect(downloader.getInstalledPacks()).toEqual([]);
    expect(fs.listFiles(modelsDir)).toEqual([]);
  });

  it('coalesces concurrent silero_vad.onnx.gz downloads when multiple packs start simultaneously', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const enFa = getLanguagePackById('en-fa')!;
    const enRuUk = getLanguagePackById('en-ru-uk')!;

    const vadContent = new TextEncoder().encode('shared-silero-vad-onnx-bytes');
    const enFaContent = new TextEncoder().encode('en-fa-pack-bytes');
    const enRuUkContent = new TextEncoder().encode('en-ru-uk-pack-bytes');

    transport.setPayload(SILERO_VAD_META.url, vadContent);
    transport.setPayload(enFa.url, enFaContent);
    transport.setPayload(enRuUk.url, enRuUkContent);

    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });
    expect(downloader.isVadInstalled()).toBe(false);

    await Promise.all([downloader.downloadPack('en-fa'), downloader.downloadPack('en-ru-uk')]);

    const vadRequests = transport.requestedUrls.filter((url) => url === SILERO_VAD_META.url);
    expect(vadRequests).toHaveLength(1);
    expect(downloader.isVadInstalled()).toBe(true);
    expect(downloader.getInstalledPacks().sort()).toEqual(['en-fa', 'en-ru-uk']);
    expect(fs.files.get(`${modelsDir}/silero_vad.onnx`)).toEqual(vadContent);
    expect(fs.files.get(`${modelsDir}/en-fa.tzf`)).toEqual(enFaContent);
    expect(fs.files.get(`${modelsDir}/en-ru-uk.tzf`)).toEqual(enRuUkContent);
    expect(fs.listFiles(modelsDir).sort()).toEqual([
      'en-fa.tzf',
      'en-ru-uk.tzf',
      'silero_vad.onnx',
    ]);
  });

  it('rejects unknown pack ids', async () => {
    const fs = new InMemoryFileStore();
    const transport = new FakeHttpTransport(fs);
    const downloader = new ModelDownloader({ modelsDir, transport, fileStore: fs });

    await expect(downloader.downloadPack('nonexistent-pack')).rejects.toBeInstanceOf(
      ModelDownloadError,
    );
  });
});
