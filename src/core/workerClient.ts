import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type { WorkerTransport } from './stateMachine.js';
import type { WorkerCommand, WorkerEvent } from './types.js';

export interface WorkerLogger {
  warn(message: string): void;
  error(message: string): void;
}

export interface WorkerClientOptions {
  getHelperPath: () => string;
  autoRestart?: boolean;
  initialRestartDelayMs?: number;
  maxRestartDelayMs?: number;
  logger?: WorkerLogger;
}

const DEFAULT_INITIAL_RESTART_DELAY_MS = 500;
const DEFAULT_MAX_RESTART_DELAY_MS = 10_000;

function isWorkerEvent(value: unknown): value is WorkerEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return (
    type === 'ready' ||
    type === 'levels' ||
    type === 'partial_text' ||
    type === 'transcription' ||
    type === 'devices' ||
    type === 'error'
  );
}

/**
 * GJS Gio.Subprocess client speaking newline-delimited JSON (NDJSON) to `transcriber-helper`.
 * Handles async line framing, serialized stdin writes, crash reporting, and exponential-backoff
 * auto-restart on unexpected termination.
 */
export class WorkerClient implements WorkerTransport {
  private readonly getHelperPath: () => string;
  private readonly autoRestart: boolean;
  private readonly initialRestartDelayMs: number;
  private readonly maxRestartDelayMs: number;
  private readonly logger: WorkerLogger;
  private readonly encoder = new TextEncoder();

  private subprocess: Gio.Subprocess | null = null;
  private stdinStream: Gio.OutputStream | null = null;
  private stdoutReader: Gio.DataInputStream | null = null;
  private stderrReader: Gio.DataInputStream | null = null;
  private cancellable: Gio.Cancellable | null = null;

  private writeQueue: Uint8Array[] = [];
  private isWriting = false;

  private lastLoadModelsCmd: Extract<WorkerCommand, { type: 'load_models' }> | null = null;
  private restartDelayMs: number;
  private restartTimerId: number | null = null;
  private shuttingDown = false;
  private destroyed = false;

  private readonly eventListeners = new Set<(event: WorkerEvent) => void>();
  private readonly crashListeners = new Set<(reason: string) => void>();

  constructor(options: WorkerClientOptions) {
    this.getHelperPath = options.getHelperPath;
    this.autoRestart = options.autoRestart ?? true;
    this.initialRestartDelayMs = options.initialRestartDelayMs ?? DEFAULT_INITIAL_RESTART_DELAY_MS;
    this.maxRestartDelayMs = options.maxRestartDelayMs ?? DEFAULT_MAX_RESTART_DELAY_MS;
    this.restartDelayMs = this.initialRestartDelayMs;
    this.logger = options.logger ?? {
      warn: (msg) => console.warn(`[transcriber-worker] ${msg}`),
      error: (msg) => console.error(`[transcriber-worker] ${msg}`),
    };
  }

  isRunning(): boolean {
    return this.subprocess !== null && !this.destroyed;
  }

  start(): void {
    if (this.destroyed || this.subprocess !== null) {
      return;
    }

    this.cancelPendingRestart();
    this.shuttingDown = false;

    const cancellable = new Gio.Cancellable();
    const flags =
      Gio.SubprocessFlags.STDIN_PIPE |
      Gio.SubprocessFlags.STDOUT_PIPE |
      Gio.SubprocessFlags.STDERR_PIPE;

    const helperPath = this.getHelperPath();
    const subprocess = Gio.Subprocess.new([helperPath], flags);
    const stdinPipe = subprocess.get_stdin_pipe();
    const stdoutPipe = subprocess.get_stdout_pipe();
    const stderrPipe = subprocess.get_stderr_pipe();

    if (!stdinPipe || !stdoutPipe) {
      subprocess.force_exit();
      throw new Error(`Failed to open stdio pipes for helper: ${helperPath}`);
    }

    this.subprocess = subprocess;
    this.stdinStream = stdinPipe;
    this.stdoutReader = Gio.DataInputStream.new(stdoutPipe);
    this.cancellable = cancellable;
    this.writeQueue = [];
    this.isWriting = false;

    this.readNextStdoutLine(subprocess, this.stdoutReader, cancellable);
    if (stderrPipe) {
      this.stderrReader = Gio.DataInputStream.new(stderrPipe);
      this.readNextStderrLine(subprocess, this.stderrReader, cancellable);
    }
    this.watchProcessExit(subprocess, cancellable);
  }

  send(cmd: WorkerCommand): void {
    if (this.destroyed) {
      throw new Error('WorkerClient has been destroyed');
    }

    if (cmd.type === 'load_models') {
      this.lastLoadModelsCmd = { ...cmd };
    }
    if (cmd.type === 'shutdown') {
      this.shuttingDown = true;
    }

    if (!this.subprocess) {
      if (cmd.type === 'shutdown') {
        return;
      }
      this.start();
      if (cmd.type !== 'load_models' && this.lastLoadModelsCmd) {
        const loadLine = `${JSON.stringify(this.lastLoadModelsCmd)}\n`;
        this.writeQueue.push(this.encoder.encode(loadLine));
      }
    }

    const line = `${JSON.stringify(cmd)}\n`;
    this.writeQueue.push(this.encoder.encode(line));
    this.pumpWriteQueue();
  }

  onEvent(listener: (event: WorkerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onCrash(listener: (reason: string) => void): () => void {
    this.crashListeners.add(listener);
    return () => {
      this.crashListeners.delete(listener);
    };
  }

  shutdown(): void {
    if (this.destroyed) {
      return;
    }
    this.cancelPendingRestart();
    this.shuttingDown = true;

    if (this.subprocess && this.stdinStream) {
      try {
        this.send({ type: 'shutdown' });
      } catch {
        // Process may already be closing.
      }
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.shuttingDown = true;
    this.cancelPendingRestart();

    const proc = this.subprocess;
    const cancellable = this.cancellable;
    const stdin = this.stdinStream;
    const stdout = this.stdoutReader;
    const stderr = this.stderrReader;

    this.subprocess = null;
    this.stdinStream = null;
    this.stdoutReader = null;
    this.stderrReader = null;
    this.cancellable = null;
    this.writeQueue = [];
    this.isWriting = false;

    if (proc && stdin) {
      try {
        const bytes = this.encoder.encode(`${JSON.stringify({ type: 'shutdown' })}\n`);
        stdin.write_all(bytes, null);
      } catch {
        // Ignore write error during teardown.
      }
    }

    try {
      cancellable?.cancel();
    } catch {
      // Ignore cancel error.
    }

    try {
      stdin?.close(null);
    } catch {
      // Ignore close error.
    }

    try {
      stdout?.close(null);
    } catch {
      // Ignore close error.
    }

    try {
      stderr?.close(null);
    } catch {
      // Ignore close error.
    }

    try {
      proc?.force_exit();
    } catch {
      // Ignore exit error.
    }

    this.eventListeners.clear();
    this.crashListeners.clear();
  }

  private pumpWriteQueue(): void {
    if (this.isWriting || this.writeQueue.length === 0) {
      return;
    }
    const stream = this.stdinStream;
    const cancellable = this.cancellable;
    if (!stream || !cancellable) {
      return;
    }

    const chunk = this.writeQueue.shift()!;
    this.isWriting = true;

    stream.write_all_async(chunk, GLib.PRIORITY_DEFAULT, cancellable, (_src, res) => {
      if (this.stdinStream !== stream) {
        try {
          stream.write_all_finish(res);
        } catch {
          // Ignore stale write completion from a previous subprocess.
        }
        return;
      }

      try {
        stream.write_all_finish(res);
      } catch (err) {
        this.writeQueue = [];
        if (!this.shuttingDown && !this.destroyed && !cancellable.is_cancelled()) {
          this.logger.error(`Failed to write command to worker stdin: ${String(err)}`);
        }
      } finally {
        if (this.stdinStream === stream) {
          this.isWriting = false;
          this.pumpWriteQueue();
        }
      }
    });
  }

  private readNextStdoutLine(
    proc: Gio.Subprocess,
    reader: Gio.DataInputStream,
    cancellable: Gio.Cancellable,
  ): void {
    reader.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (_src, res) => {
      if (this.destroyed || this.subprocess !== proc) {
        return;
      }

      let line: string | null = null;
      try {
        [line] = reader.read_line_finish_utf8(res);
      } catch (err) {
        if (!this.shuttingDown && !this.destroyed && !cancellable.is_cancelled()) {
          this.logger.error(`Failed reading worker stdout: ${String(err)}`);
        }
        return;
      }

      if (line === null) {
        // EOF reached; exit watcher handles crash/restart.
        return;
      }

      const trimmed = line.trim();
      if (trimmed.length > 0) {
        this.handleStdoutLine(trimmed);
      }

      this.readNextStdoutLine(proc, reader, cancellable);
    });
  }

  private readNextStderrLine(
    proc: Gio.Subprocess,
    reader: Gio.DataInputStream,
    cancellable: Gio.Cancellable,
  ): void {
    reader.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (_src, res) => {
      if (this.destroyed || this.subprocess !== proc) {
        return;
      }

      let line: string | null = null;
      try {
        [line] = reader.read_line_finish_utf8(res);
      } catch {
        return;
      }

      if (line === null) {
        return;
      }

      const trimmed = line.trim();
      if (trimmed.length > 0) {
        this.logger.warn(trimmed);
      }

      this.readNextStderrLine(proc, reader, cancellable);
    });
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.logger.warn(`Ignoring malformed NDJSON line from worker: ${String(err)}`);
      return;
    }

    if (!isWorkerEvent(parsed)) {
      this.logger.warn(`Ignoring unknown worker event: ${line}`);
      return;
    }

    if (parsed.type === 'ready') {
      this.restartDelayMs = this.initialRestartDelayMs;
    }

    for (const listener of [...this.eventListeners]) {
      listener(parsed);
    }
  }

  private watchProcessExit(proc: Gio.Subprocess, cancellable: Gio.Cancellable): void {
    proc.wait_async(cancellable, (_src, res) => {
      try {
        proc.wait_finish(res);
      } catch {
        // Cancelled during destroy or wait error.
      }

      if (this.subprocess !== proc) {
        return;
      }

      this.cleanupCurrentProcess();

      if (this.destroyed || this.shuttingDown) {
        return;
      }

      const reason = this.describeExit(proc);
      this.logger.error(`Worker crashed unexpectedly: ${reason}`);

      for (const listener of [...this.crashListeners]) {
        listener(reason);
      }

      if (this.autoRestart) {
        this.scheduleRestart();
      }
    });
  }

  private describeExit(proc: Gio.Subprocess): string {
    if (proc.get_if_signaled()) {
      return `Helper terminated by signal ${proc.get_term_sig()}`;
    }
    if (proc.get_if_exited()) {
      return `Helper exited with status ${proc.get_exit_status()}`;
    }
    return 'Helper exited unexpectedly';
  }

  private cleanupCurrentProcess(): void {
    const cancellable = this.cancellable;
    const stdin = this.stdinStream;
    const stdout = this.stdoutReader;
    const stderr = this.stderrReader;

    this.subprocess = null;
    this.stdinStream = null;
    this.stdoutReader = null;
    this.stderrReader = null;
    this.cancellable = null;
    this.writeQueue = [];
    this.isWriting = false;

    try {
      cancellable?.cancel();
    } catch {
      // Ignore.
    }
    try {
      stdin?.close(null);
    } catch {
      // Ignore.
    }
    try {
      stdout?.close(null);
    } catch {
      // Ignore.
    }
    try {
      stderr?.close(null);
    } catch {
      // Ignore.
    }
  }

  private scheduleRestart(): void {
    if (this.destroyed || this.shuttingDown || this.restartTimerId !== null) {
      return;
    }

    const delayMs = this.restartDelayMs;
    this.restartDelayMs = Math.min(this.maxRestartDelayMs, this.restartDelayMs * 2);

    this.restartTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
      this.restartTimerId = null;
      if (this.destroyed || this.shuttingDown) {
        return GLib.SOURCE_REMOVE;
      }

      try {
        this.start();
        if (this.lastLoadModelsCmd) {
          this.send(this.lastLoadModelsCmd);
        }
      } catch (err) {
        this.logger.error(`Failed to restart worker: ${String(err)}`);
        this.scheduleRestart();
      }

      return GLib.SOURCE_REMOVE;
    });
  }

  private cancelPendingRestart(): void {
    if (this.restartTimerId !== null) {
      GLib.source_remove(this.restartTimerId);
      this.restartTimerId = null;
    }
  }
}
