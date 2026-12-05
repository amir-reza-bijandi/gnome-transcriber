import { MODEL_CATALOG, SILERO_VAD_META, TINYLID_META, getLanguagePackById } from './catalog.js';
import type { DownloadCancellable, DownloadProgress, ModelFileMeta } from './types.js';

export class ModelDownloadError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ModelDownloadError';
  }
}

export class DownloadCancelledError extends Error {
  constructor(message = 'Model download cancelled') {
    super(message);
    this.name = 'DownloadCancelledError';
  }
}

export interface HttpTransport {
  download(
    url: string,
    destPath: string,
    onProgress?: (bytesDownloaded: number, totalBytes: number) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void>;
}

export interface FileStore {
  ensureDir(dirPath: string): void;
  exists(filePath: string): boolean;
  listFiles(dirPath: string): string[];
  remove(filePath: string): void;
  rename(fromPath: string, toPath: string): void;
  gunzip(srcPath: string, destPath: string, cancellable?: DownloadCancellable): Promise<void>;
  sha256?(filePath: string): Promise<string>;
}

export interface ModelDownloaderOptions {
  modelsDir: string;
  transport: HttpTransport;
  fileStore: FileStore;
}

function joinPath(dir: string, filename: string): string {
  return dir.endsWith('/') ? `${dir}${filename}` : `${dir}/${filename}`;
}

export class ModelDownloader {
  private readonly modelsDir: string;
  private readonly transport: HttpTransport;
  private readonly fileStore: FileStore;
  private vadDownloadPromise: Promise<void> | null = null;

  constructor(options: ModelDownloaderOptions) {
    this.modelsDir = options.modelsDir;
    this.transport = options.transport;
    this.fileStore = options.fileStore;
  }

  getModelsDir(): string {
    return this.modelsDir;
  }

  isVadInstalled(): boolean {
    return this.fileStore.exists(joinPath(this.modelsDir, SILERO_VAD_META.filename));
  }

  isTinylidInstalled(): boolean {
    return this.fileStore.exists(joinPath(this.modelsDir, TINYLID_META.filename));
  }

  getInstalledPacks(): string[] {
    let files: string[];
    try {
      files = this.fileStore.listFiles(this.modelsDir);
    } catch {
      return [];
    }

    const fileSet = new Set(files);
    return MODEL_CATALOG.filter((pack) => fileSet.has(pack.filename)).map((pack) => pack.id);
  }

  async downloadPack(
    packId: string,
    onProgress?: (progress: DownloadProgress) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    const pack = getLanguagePackById(packId);
    if (!pack) {
      throw new ModelDownloadError(`Unknown language pack: ${packId}`);
    }

    // tinyasr::Models::load requires silero_vad.onnx alongside any .tzf pack.
    if (!this.isVadInstalled()) {
      await this.ensureVadDownloaded(onProgress, cancellable);
    }

    await this.downloadAsset(pack, onProgress, cancellable);
  }

  private async ensureVadDownloaded(
    onProgress?: (progress: DownloadProgress) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    if (cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }

    if (!this.vadDownloadPromise) {
      this.vadDownloadPromise = this.downloadAsset(
        SILERO_VAD_META,
        onProgress,
        cancellable,
      ).finally(() => {
        this.vadDownloadPromise = null;
      });
    }

    await this.vadDownloadPromise;

    if (cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }
  }

  async downloadTinylid(
    onProgress?: (progress: DownloadProgress) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    await this.downloadAsset(TINYLID_META, onProgress, cancellable);
  }

  async deletePack(packId: string): Promise<void> {
    const pack = getLanguagePackById(packId);
    if (!pack) {
      throw new ModelDownloadError(`Unknown language pack: ${packId}`);
    }

    this.safeRemove(joinPath(this.modelsDir, pack.filename));
    this.safeRemove(joinPath(this.modelsDir, `${pack.filename}.part`));
    this.safeRemove(joinPath(this.modelsDir, `${pack.archiveFilename}.part`));
  }

  async deleteTinylid(): Promise<void> {
    this.safeRemove(joinPath(this.modelsDir, TINYLID_META.filename));
    this.safeRemove(joinPath(this.modelsDir, `${TINYLID_META.filename}.part`));
    this.safeRemove(joinPath(this.modelsDir, `${TINYLID_META.archiveFilename}.part`));
  }

  private async downloadAsset(
    meta: ModelFileMeta,
    onProgress?: (progress: DownloadProgress) => void,
    cancellable?: DownloadCancellable,
  ): Promise<void> {
    if (cancellable?.isCancelled()) {
      throw new DownloadCancelledError();
    }

    this.fileStore.ensureDir(this.modelsDir);

    const finalPath = joinPath(this.modelsDir, meta.filename);
    const archivePartPath = joinPath(this.modelsDir, `${meta.archiveFilename}.part`);
    const decompressedPartPath = joinPath(this.modelsDir, `${meta.filename}.part`);

    this.safeRemove(archivePartPath);
    this.safeRemove(decompressedPartPath);

    try {
      await this.transport.download(
        meta.url,
        archivePartPath,
        (bytesDownloaded, totalBytes) => {
          const effectiveTotal = totalBytes > 0 ? totalBytes : meta.approxSizeBytes;
          const fraction =
            effectiveTotal > 0 ? Math.min(1, Math.max(0, bytesDownloaded / effectiveTotal)) : 0;
          onProgress?.({
            assetId: meta.id,
            stage: 'downloading',
            bytesDownloaded,
            totalBytes: effectiveTotal,
            fraction,
          });
        },
        cancellable,
      );

      if (cancellable?.isCancelled()) {
        throw new DownloadCancelledError();
      }

      if (meta.archiveFilename !== meta.filename) {
        onProgress?.({
          assetId: meta.id,
          stage: 'decompressing',
          bytesDownloaded: meta.approxSizeBytes,
          totalBytes: meta.approxSizeBytes,
          fraction: 1,
        });

        await this.fileStore.gunzip(archivePartPath, decompressedPartPath, cancellable);
      }

      if (cancellable?.isCancelled()) {
        throw new DownloadCancelledError();
      }

      if (meta.sha256 && this.fileStore.sha256) {
        onProgress?.({
          assetId: meta.id,
          stage: 'verifying',
          bytesDownloaded: meta.approxSizeBytes,
          totalBytes: meta.approxSizeBytes,
          fraction: 1,
        });

        const actualHash = await this.fileStore.sha256(decompressedPartPath);
        if (actualHash.toLowerCase() !== meta.sha256.toLowerCase()) {
          throw new ModelDownloadError(
            `Integrity verification failed for ${meta.filename}: expected ${meta.sha256}, got ${actualHash}`,
          );
        }
      }

      this.fileStore.rename(decompressedPartPath, finalPath);
      this.safeRemove(archivePartPath);
    } catch (error) {
      this.safeRemove(archivePartPath);
      this.safeRemove(decompressedPartPath);
      throw error;
    }
  }

  private safeRemove(filePath: string): void {
    try {
      if (this.fileStore.exists(filePath)) {
        this.fileStore.remove(filePath);
      }
    } catch {
      // Best-effort cleanup of temp/partial files.
    }
  }
}
