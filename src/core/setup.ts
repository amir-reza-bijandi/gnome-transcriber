import type Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type { ModelDownloader } from './downloader.js';
import { getHelperPath, helperVersion } from './helperPath.js';

export function getSetupStep(settings: Gio.Settings, models: ModelDownloader) {
  if (!GLib.file_test(getHelperPath(), GLib.FileTest.IS_EXECUTABLE)) {
    return {
      page: 'General',
      message: `This version of Transcriber requires helper ${helperVersion}. Install it using the command in General.`,
    };
  }
  if (!GLib.find_program_in_path('pw-record') && !GLib.find_program_in_path('parec')) {
    return {
      page: 'General',
      message:
        'Install the PipeWire recording tool (pw-record) or PulseAudio utilities (parec) with your distribution’s package manager.',
    };
  }
  const packs = models.getInstalledPacks();
  if (packs.length === 0 || !models.isVadInstalled()) {
    return {
      page: 'Languages',
      message: 'Download a language pack in Languages. This also installs the speech detector.',
    };
  }
  if (
    settings.get_string('language-mode') === 'pinned' &&
    !packs.includes(settings.get_string('active-language-pack'))
  ) {
    return { page: 'Languages', message: 'Select an installed language pack in Languages.' };
  }
  if (
    !settings.get_boolean('panel-indicator-enabled') &&
    !settings.get_strv('record-hotkey').length
  ) {
    return {
      page: 'General',
      message: 'Choose a recording shortcut in General or turn on the panel indicator.',
    };
  }
  return null;
}
