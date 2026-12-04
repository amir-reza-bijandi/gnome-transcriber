import Gio from 'gi://Gio';
import Secret from 'gi://Secret?version=1';
import type { PostProcessProvider } from '../core/types.js';

const FALLBACK_KEY = 'postprocess-api-key-fallback';

const SECRET_SCHEMA = Secret.Schema.new(
  'org.gnome.shell.extensions.transcriber',
  Secret.SchemaFlags.NONE,
  {
    provider: Secret.SchemaAttributeType.STRING,
  },
);

function lookupPasswordAsync(provider: PostProcessProvider): Promise<string | null> {
  return new Promise((resolve, reject) => {
    Secret.password_lookup(SECRET_SCHEMA, { provider }, null, (_src, res) => {
      try {
        const result = Secret.password_lookup_finish(res);
        resolve(result ?? null);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function storePasswordAsync(provider: PostProcessProvider, key: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const label = `Transcriber API Key (${provider})`;
    Secret.password_store(
      SECRET_SCHEMA,
      { provider },
      Secret.COLLECTION_DEFAULT,
      label,
      key,
      null,
      (_src, res) => {
        try {
          resolve(Secret.password_store_finish(res));
        } catch (err) {
          reject(err);
        }
      },
    );
  });
}

function clearPasswordAsync(provider: PostProcessProvider): Promise<boolean> {
  return new Promise((resolve, reject) => {
    Secret.password_clear(SECRET_SCHEMA, { provider }, null, (_src, res) => {
      try {
        resolve(Secret.password_clear_finish(res));
      } catch (err) {
        reject(err);
      }
    });
  });
}

export class SecretStore {
  constructor(private readonly settings?: Gio.Settings) {}

  async getApiKey(provider: PostProcessProvider): Promise<string> {
    try {
      const secret = await lookupPasswordAsync(provider);
      if (secret !== null && secret.length > 0) {
        return secret;
      }
    } catch {
      // Keyring locked or unavailable; fall back to GSettings below.
    }

    if (this.settings) {
      return this.settings.get_string(FALLBACK_KEY);
    }
    return '';
  }

  async setApiKey(provider: PostProcessProvider, key: string): Promise<void> {
    const trimmed = key.trim();
    if (trimmed.length === 0) {
      try {
        await clearPasswordAsync(provider);
      } catch {
        // Ignore keyring clear errors when keyring is unavailable.
      }
      if (this.settings) {
        this.settings.set_string(FALLBACK_KEY, '');
      }
      return;
    }

    try {
      const stored = await storePasswordAsync(provider, trimmed);
      if (stored) {
        if (this.settings && this.settings.get_string(FALLBACK_KEY).length > 0) {
          this.settings.set_string(FALLBACK_KEY, '');
        }
        return;
      }
    } catch {
      // Keyring locked or unavailable; fall back to GSettings below.
    }

    if (this.settings) {
      this.settings.set_string(FALLBACK_KEY, trimmed);
    }
  }
}
