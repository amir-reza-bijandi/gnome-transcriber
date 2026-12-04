import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {
  PostProcessError,
  type HttpClient,
  type HttpResponse,
  type PostProcessCancellable,
} from './types.js';

function sendAndReadAsync(
  session: Soup.Session,
  message: Soup.Message,
  cancellable: Gio.Cancellable,
): Promise<GLib.Bytes> {
  return new Promise((resolve, reject) => {
    const soupCancellable = cancellable as unknown as Parameters<
      Soup.Session['send_and_read_async']
    >[2];
    session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, soupCancellable, (_src, res) => {
      try {
        resolve(session.send_and_read_finish(res) as unknown as GLib.Bytes);
      } catch (err) {
        reject(err);
      }
    });
  });
}

export class GjsHttpClient implements HttpClient {
  private readonly session: Soup.Session;

  constructor(session?: Soup.Session) {
    this.session = session ?? new Soup.Session();
  }

  async request(
    req: {
      url: string;
      method: 'GET' | 'POST';
      headers: Record<string, string>;
      body?: string;
      timeoutSec: number;
    },
    cancellable?: PostProcessCancellable,
  ): Promise<HttpResponse> {
    if (cancellable?.isCancelled()) {
      throw new PostProcessError('Post-processing cancelled', { code: 'cancelled' });
    }

    const message = Soup.Message.new(req.method, req.url);
    if (!message) {
      throw new PostProcessError(`Invalid request URL: ${req.url}`, { code: 'invalid_config' });
    }

    const requestHeaders = message.get_request_headers();
    let contentType = 'application/json';
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.toLowerCase() === 'content-type') {
        contentType = value;
      } else {
        requestHeaders.replace(key, value);
      }
    }

    if (req.body !== undefined) {
      const encodedBody = new TextEncoder().encode(req.body);
      message.set_request_body_from_bytes(contentType, new GLib.Bytes(encodedBody));
    }

    const gioCancellable = new Gio.Cancellable();
    let timedOut = false;
    const timeoutSec = Math.max(1, Math.round(req.timeoutSec));

    let timeoutId: number | null = GLib.timeout_add_seconds(
      GLib.PRIORITY_DEFAULT,
      timeoutSec,
      () => {
        timeoutId = null;
        timedOut = true;
        gioCancellable.cancel();
        return GLib.SOURCE_REMOVE;
      },
    );

    const cleanupCancel =
      cancellable?.onCancel?.(() => {
        gioCancellable.cancel();
      }) ?? (() => {});

    try {
      const bytes = await sendAndReadAsync(this.session, message, gioCancellable);
      const rawData = bytes.get_data() ?? new Uint8Array();
      const body = new TextDecoder('utf-8').decode(rawData);
      return {
        status: message.get_status(),
        body,
      };
    } catch (err) {
      if (timedOut) {
        throw new PostProcessError(`Post-processing request timed out after ${timeoutSec}s`, {
          code: 'timeout',
          cause: err,
        });
      }
      if (cancellable?.isCancelled() || gioCancellable.is_cancelled()) {
        throw new PostProcessError('Post-processing cancelled', {
          code: 'cancelled',
          cause: err,
        });
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      throw new PostProcessError(`HTTP request failed: ${errorMessage}`, {
        code: 'network_error',
        cause: err,
      });
    } finally {
      cleanupCancel();
      if (timeoutId !== null) {
        GLib.source_remove(timeoutId);
        timeoutId = null;
      }
    }
  }
}
