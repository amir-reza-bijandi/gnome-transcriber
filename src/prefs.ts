import type Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { createGjsModelDownloader } from './core/gjsDownloaderAdapter.js';
import { createGjsHistoryStore } from './core/gjsHistoryAdapter.js';
import { GjsHttpClient } from './postprocess/gjsHttpClient.js';
import { PostProcessor } from './postprocess/index.js';
import { SecretStore } from './postprocess/secrets.js';
import { buildGeneralPage } from './prefs/generalPage.js';
import { buildHistoryPage } from './prefs/historyPage.js';
import { buildLanguagesPage } from './prefs/languagesPage.js';
import { buildPostProcessPage } from './prefs/postProcessPage.js';

export default class TranscriberPreferences extends ExtensionPreferences {
  override async fillPreferencesWindow(window: Adw.PreferencesWindow): Promise<void> {
    const display = Gdk.Display.get_default();
    if (display) {
      const iconTheme = Gtk.IconTheme.get_for_display(display);
      const iconsDir = `${this.path}/icons`;
      const existingPaths = iconTheme.get_search_path() ?? [];
      if (!existingPaths.includes(iconsDir)) {
        iconTheme.add_search_path(iconsDir);
      }
    }

    window.set_default_size(760, 700);
    window.set_search_enabled(true);

    const settings = this.getSettings();
    const downloader = createGjsModelDownloader();
    const historyStore = createGjsHistoryStore({
      maxEntries: settings.get_int('history-max-entries'),
    });
    const secretStore = new SecretStore(settings);
    const postProcessor = new PostProcessor(new GjsHttpClient());

    const cleanups: Array<() => void> = [];
    const registerCleanup = (fn: () => void): void => {
      cleanups.push(fn);
    };

    let cleanedUp = false;
    window.connect('close-request', () => {
      if (!cleanedUp) {
        cleanedUp = true;
        for (const fn of cleanups) {
          try {
            fn();
          } catch {
            // Ignore cleanup errors on window close.
          }
        }
        cleanups.length = 0;
      }
      return false;
    });

    window.add(buildGeneralPage(settings, registerCleanup));
    window.add(buildLanguagesPage(settings, downloader, registerCleanup));
    window.add(buildPostProcessPage(settings, secretStore, postProcessor, registerCleanup));
    window.add(
      buildHistoryPage(settings, historyStore, secretStore, postProcessor, registerCleanup),
    );
  }
}
