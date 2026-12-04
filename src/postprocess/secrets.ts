import Gio from 'gi://Gio';
import Secret from 'gi://Secret?version=1';
import type { PostProcessProvider } from '../core/types.js';
import {
  DEFAULT_PROVIDER_PRESET_ID,
  deleteFallbackApiKey,
  presetSecretKey,
  readFallbackApiKey,
  writeFallbackApiKey,
} from './secretFallback.js';

const FALLBACK_KEY = 'postprocess-api-key-fallback';
const LEGACY_PROVIDERS: readonly PostProcessProvider[] = ['openai', 'gemini', 'anthropic'];

const SECRET_SCHEMA = Secret.Schema.new(
  'org.gnome.shell.extensions.transcriber',
  Secret.SchemaFlags.NONE,
  {
    provider: Secret.SchemaAttributeType.STRING,
  },
);

function lookupPasswordAsync(keyId: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    Secret.password_lookup(SECRET_SCHEMA, { provider: keyId }, null, (_src, res) => {
      try {
        const result = Secret.password_lookup_finish(res);
        resolve(result ?? null);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function storePasswordAsync(keyId: string, key: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const label = `Transcriber API Key (${keyId})`;
    Secret.password_store(
      SECRET_SCHEMA,
      { provider: keyId },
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

function clearPasswordAsync(keyId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    Secret.password_clear(SECRET_SCHEMA, { provider: keyId }, null, (_src, res) => {
      try {
        resolve(Secret.password_clear_finish(res));
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function clearAllLegacyPasswordsAsync(): Promise<void> {
  for (const legacy of LEGACY_PROVIDERS) {
    try {
      await clearPasswordAsync(legacy);
    } catch {
      // Ignore keyring clear errors when keyring is unavailable.
    }
  }
}

export class SecretStore {
  constructor(private readonly settings?: Gio.Settings) {}

  async getPresetApiKey(presetId: string, legacyProvider?: PostProcessProvider): Promise<string> {
    const keyId = presetSecretKey(presetId);
    try {
      const secret = await lookupPasswordAsync(keyId);
      if (secret !== null && secret.length > 0) {
        return secret;
      }
      if (presetId === DEFAULT_PROVIDER_PRESET_ID && legacyProvider) {
        const legacySecret = await lookupPasswordAsync(legacyProvider);
        if (legacySecret !== null && legacySecret.length > 0) {
          return legacySecret;
        }
      }
    } catch {
      // Keyring locked or unavailable; fall back to GSettings below.
    }

    if (this.settings) {
      return readFallbackApiKey(this.settings.get_string(FALLBACK_KEY), presetId);
    }
    return '';
  }

  async setPresetApiKey(
    presetId: string,
    key: string,
    _legacyProvider?: PostProcessProvider,
  ): Promise<void> {
    const keyId = presetSecretKey(presetId);
    const trimmed = key.trim();

    if (trimmed.length === 0) {
      try {
        await clearPasswordAsync(keyId);
        if (presetId === DEFAULT_PROVIDER_PRESET_ID) {
          await clearAllLegacyPasswordsAsync();
        }
      } catch {
        // Ignore keyring clear errors when keyring is unavailable.
      }
      if (this.settings) {
        const next = writeFallbackApiKey(this.settings.get_string(FALLBACK_KEY), presetId, '');
        this.settings.set_string(FALLBACK_KEY, next);
      }
      return;
    }

    try {
      const stored = await storePasswordAsync(keyId, trimmed);
      if (stored) {
        if (presetId === DEFAULT_PROVIDER_PRESET_ID) {
          await clearAllLegacyPasswordsAsync();
        }
        if (this.settings) {
          const next = deleteFallbackApiKey(this.settings.get_string(FALLBACK_KEY), presetId);
          if (this.settings.get_string(FALLBACK_KEY) !== next) {
            this.settings.set_string(FALLBACK_KEY, next);
          }
        }
        return;
      }
    } catch {
      // Keyring locked or unavailable; fall back to GSettings below.
    }

    if (this.settings) {
      const next = writeFallbackApiKey(this.settings.get_string(FALLBACK_KEY), presetId, trimmed);
      this.settings.set_string(FALLBACK_KEY, next);
    }
  }

  async deletePresetApiKey(presetId: string): Promise<void> {
    const keyId = presetSecretKey(presetId);
    try {
      await clearPasswordAsync(keyId);
      if (presetId === DEFAULT_PROVIDER_PRESET_ID) {
        await clearAllLegacyPasswordsAsync();
      }
    } catch {
      // Ignore keyring clear errors when keyring is unavailable.
    }
    if (this.settings) {
      const next = deleteFallbackApiKey(this.settings.get_string(FALLBACK_KEY), presetId);
      if (this.settings.get_string(FALLBACK_KEY) !== next) {
        this.settings.set_string(FALLBACK_KEY, next);
      }
    }
  }

  async getApiKey(provider: PostProcessProvider): Promise<string> {
    return this.getPresetApiKey(DEFAULT_PROVIDER_PRESET_ID, provider);
  }

  async setApiKey(provider: PostProcessProvider, key: string): Promise<void> {
    return this.setPresetApiKey(DEFAULT_PROVIDER_PRESET_ID, key, provider);
  }
}
