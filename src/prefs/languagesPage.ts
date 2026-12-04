import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import { MODEL_CATALOG, SILERO_VAD_META, TINYLID_META } from '../core/catalog.js';
import { DownloadCancelledError, type ModelDownloader } from '../core/downloader.js';
import { wrapGioCancellable } from '../core/gjsDownloaderAdapter.js';
import type { DownloadProgress, LanguageMode, LanguagePackMeta } from '../core/types.js';

const LANGUAGE_MODES: readonly { value: LanguageMode; label: string }[] = [
  { value: 'pinned', label: 'Pinned Language Pack' },
  { value: 'auto', label: 'Auto-Detect (tinylid)' },
];

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatProgressText(progress: DownloadProgress): string {
  const pct = Math.round(progress.fraction * 100);
  switch (progress.stage) {
    case 'downloading':
      return progress.assetId === SILERO_VAD_META.id
        ? `Downloading VAD… ${pct}%`
        : `Downloading… ${pct}%`;
    case 'decompressing':
      return progress.assetId === SILERO_VAD_META.id ? 'Decompressing VAD…' : 'Decompressing…';
    case 'verifying':
      return 'Verifying…';
  }
}

export function buildLanguagesPage(
  settings: Gio.Settings,
  downloader: ModelDownloader,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: 'Languages',
    icon_name: 'preferences-desktop-locale-symbolic',
  });

  const activeDownloads = new Set<Gio.Cancellable>();
  let disposed = false;

  registerCleanup(() => {
    disposed = true;
    for (const cancellable of activeDownloads) {
      cancellable.cancel();
    }
    activeDownloads.clear();
  });

  // --- Language Mode Group ---
  const modeGroup = new Adw.PreferencesGroup({
    title: 'Language Mode',
    description:
      'The English + Persian (en-fa) pack handles both English and Persian in a single model. silero_vad.onnx (~1.8 MiB) is installed automatically on your first language pack download.',
  });

  const modeRow = new Adw.ComboRow({
    title: 'Selection Mode',
    subtitle: 'Use a pinned language pack or detect language automatically via tinylid',
    model: Gtk.StringList.new(LANGUAGE_MODES.map((m) => m.label)),
  });

  const lidWarningRow = new Adw.ActionRow({
    title: 'tinylid Model Required',
    subtitle: 'Download the ~3.9 MiB language identifier to enable Auto-Detect',
    visible: false,
  });
  lidWarningRow.add_prefix(
    new Gtk.Image({
      icon_name: 'dialog-warning-symbolic',
      css_classes: ['warning'],
      valign: Gtk.Align.CENTER,
    }),
  );
  const lidWarningDownloadBtn = new Gtk.Button({
    label: 'Download',
    valign: Gtk.Align.CENTER,
    css_classes: ['suggested-action', 'pill'],
  });
  lidWarningRow.add_suffix(lidWarningDownloadBtn);

  const syncLidWarning = (): void => {
    const isAuto = settings.get_string('language-mode') === 'auto';
    lidWarningRow.set_visible(isAuto && !downloader.isTinylidInstalled());
  };

  let syncingMode = false;
  const syncModeFromSettings = (): void => {
    syncingMode = true;
    try {
      const current = settings.get_string('language-mode');
      const idx = LANGUAGE_MODES.findIndex((m) => m.value === current);
      modeRow.set_selected(idx >= 0 ? idx : 0);
      syncLidWarning();
    } finally {
      syncingMode = false;
    }
  };
  syncModeFromSettings();

  modeRow.connect('notify::selected', () => {
    if (syncingMode) {
      return;
    }
    const chosen = LANGUAGE_MODES[modeRow.get_selected()];
    if (chosen && settings.get_string('language-mode') !== chosen.value) {
      settings.set_string('language-mode', chosen.value);
    }
    syncLidWarning();
  });

  const modeChangedId = settings.connect('changed::language-mode', syncModeFromSettings);
  registerCleanup(() => {
    settings.disconnect(modeChangedId);
  });

  modeGroup.add(modeRow);
  modeGroup.add(lidWarningRow);
  page.add(modeGroup);

  // --- Automatic Language Detection (tinylid) Group ---
  const lidGroup = new Adw.PreferencesGroup({
    title: 'Automatic Language Detection (tinylid)',
    description: 'Optional 3.9 MiB model required only when Auto-Detect mode is enabled.',
  });

  const lidRow = new Adw.ActionRow({
    title: 'tinylid Language Identifier',
    subtitle: `${formatMiB(TINYLID_META.approxSizeBytes)}`,
  });

  const lidDownloadBtn = new Gtk.Button({
    label: 'Download',
    valign: Gtk.Align.CENTER,
    css_classes: ['suggested-action'],
  });
  const lidCancelBtn = new Gtk.Button({
    label: 'Cancel',
    valign: Gtk.Align.CENTER,
    visible: false,
  });
  const lidDeleteBtn = new Gtk.Button({
    icon_name: 'user-trash-symbolic',
    tooltip_text: 'Delete tinylid model',
    valign: Gtk.Align.CENTER,
    css_classes: ['destructive-action', 'flat'],
    visible: false,
  });

  lidRow.add_suffix(lidDownloadBtn);
  lidRow.add_suffix(lidCancelBtn);
  lidRow.add_suffix(lidDeleteBtn);

  const lidProgressBar = new Gtk.ProgressBar({
    show_text: true,
    hexpand: true,
    margin_top: 8,
    margin_bottom: 8,
    margin_start: 12,
    margin_end: 12,
  });
  const lidProgressRow = new Adw.PreferencesRow({
    activatable: false,
    visible: false,
    child: lidProgressBar,
  });

  const lidErrorLabel = new Gtk.Label({
    xalign: 0,
    wrap: true,
    margin_top: 6,
    margin_bottom: 6,
    margin_start: 12,
    margin_end: 12,
    css_classes: ['error'],
  });
  const lidErrorRow = new Adw.PreferencesRow({
    activatable: false,
    visible: false,
    child: lidErrorLabel,
  });

  let lidCancellable: Gio.Cancellable | null = null;

  const updateLidUi = (downloading: boolean): void => {
    const installed = downloader.isTinylidInstalled();
    const statusText = downloading ? 'Downloading…' : installed ? 'Installed' : 'Not installed';
    lidRow.set_subtitle(`${formatMiB(TINYLID_META.approxSizeBytes)} • ${statusText}`);
    lidDownloadBtn.set_visible(!installed && !downloading);
    lidCancelBtn.set_visible(downloading);
    lidDeleteBtn.set_visible(installed && !downloading);
    lidProgressRow.set_visible(downloading);
    syncLidWarning();
  };

  updateLidUi(false);

  const startLidDownload = (): void => {
    if (lidCancellable || downloader.isTinylidInstalled()) {
      return;
    }
    const cancellable = new Gio.Cancellable();
    lidCancellable = cancellable;
    activeDownloads.add(cancellable);

    lidErrorRow.set_visible(false);
    lidProgressBar.set_fraction(0);
    lidProgressBar.set_text('Starting download…');
    updateLidUi(true);

    void downloader
      .downloadTinylid((progress) => {
        if (disposed || cancellable.is_cancelled()) {
          return;
        }
        lidProgressBar.set_fraction(progress.fraction);
        lidProgressBar.set_text(formatProgressText(progress));
      }, wrapGioCancellable(cancellable))
      .then(() => {
        if (disposed) {
          return;
        }
      })
      .catch((err: unknown) => {
        if (disposed || err instanceof DownloadCancelledError || cancellable.is_cancelled()) {
          return;
        }
        lidErrorLabel.set_label(err instanceof Error ? err.message : String(err));
        lidErrorRow.set_visible(true);
      })
      .finally(() => {
        activeDownloads.delete(cancellable);
        if (lidCancellable === cancellable) {
          lidCancellable = null;
        }
        if (!disposed) {
          updateLidUi(false);
        }
      });
  };

  lidDownloadBtn.connect('clicked', startLidDownload);
  lidWarningDownloadBtn.connect('clicked', startLidDownload);

  lidCancelBtn.connect('clicked', () => {
    lidCancellable?.cancel();
  });

  lidDeleteBtn.connect('clicked', () => {
    lidErrorRow.set_visible(false);
    void downloader.deleteTinylid().finally(() => {
      if (!disposed) {
        updateLidUi(false);
      }
    });
  });

  lidGroup.add(lidRow);
  lidGroup.add(lidProgressRow);
  lidGroup.add(lidErrorRow);
  page.add(lidGroup);

  // --- tinyasr 12-Pack Catalog Group ---
  const packsGroup = new Adw.PreferencesGroup({
    title: 'Speech Recognition Language Packs (tinyasr)',
    description: 'Download one or more on-device packs and select your active/default pack.',
  });

  let firstRadio: Gtk.CheckButton | null = null;
  const packControls = new Map<
    string,
    {
      radio: Gtk.CheckButton;
      refresh: () => void;
    }
  >();

  let syncingActivePack = false;
  const syncActivePackRadios = (): void => {
    syncingActivePack = true;
    try {
      const activeId = settings.get_string('active-language-pack');
      for (const [id, ctrl] of packControls) {
        ctrl.radio.set_active(id === activeId);
      }
    } finally {
      syncingActivePack = false;
    }
  };

  const buildPackRow = (pack: LanguagePackMeta): Adw.ExpanderRow => {
    const title = pack.recommended ? `${pack.name} (Recommended)` : pack.name;
    const row = new Adw.ExpanderRow({
      title,
    });

    const radio = new Gtk.CheckButton({
      valign: Gtk.Align.CENTER,
      tooltip_text: `Set ${pack.id} as active language pack`,
    });
    if (firstRadio === null) {
      firstRadio = radio;
    } else {
      radio.set_group(firstRadio);
    }

    radio.connect('toggled', () => {
      if (syncingActivePack || !radio.get_active()) {
        return;
      }
      if (settings.get_string('active-language-pack') !== pack.id) {
        settings.set_string('active-language-pack', pack.id);
      }
    });

    row.add_prefix(radio);

    const downloadBtn = new Gtk.Button({
      label: 'Download',
      valign: Gtk.Align.CENTER,
      css_classes: ['suggested-action'],
    });
    const cancelBtn = new Gtk.Button({
      label: 'Cancel',
      valign: Gtk.Align.CENTER,
      visible: false,
    });
    const deleteBtn = new Gtk.Button({
      icon_name: 'user-trash-symbolic',
      tooltip_text: `Delete ${pack.id} pack`,
      valign: Gtk.Align.CENTER,
      css_classes: ['destructive-action', 'flat'],
      visible: false,
    });

    row.add_suffix(downloadBtn);
    row.add_suffix(cancelBtn);
    row.add_suffix(deleteBtn);

    const langCodes = pack.languages.map((code) => code.toUpperCase()).join(', ');
    const detailText =
      pack.id === 'en-fa'
        ? `Pack ID: ${pack.id} • Languages: ${langCodes} • Handles both English and Persian in a single pack.`
        : `Pack ID: ${pack.id} • Languages: ${langCodes} • File: ${pack.filename}`;

    const infoRow = new Adw.ActionRow({
      title: 'Pack Details',
      subtitle: detailText,
      activatable: false,
    });
    row.add_row(infoRow);

    const progressBar = new Gtk.ProgressBar({
      show_text: true,
      hexpand: true,
      margin_top: 8,
      margin_bottom: 8,
      margin_start: 12,
      margin_end: 12,
    });
    const progressRow = new Adw.PreferencesRow({
      activatable: false,
      visible: false,
      child: progressBar,
    });
    row.add_row(progressRow);

    const errorLabel = new Gtk.Label({
      xalign: 0,
      wrap: true,
      margin_top: 6,
      margin_bottom: 6,
      margin_start: 12,
      margin_end: 12,
      css_classes: ['error'],
    });
    const errorRow = new Adw.PreferencesRow({
      activatable: false,
      visible: false,
      child: errorLabel,
    });
    row.add_row(errorRow);

    let packCancellable: Gio.Cancellable | null = null;

    const refresh = (): void => {
      const installed = downloader.getInstalledPacks().includes(pack.id);
      const downloading = packCancellable !== null;
      const statusText = downloading ? 'Downloading…' : installed ? 'Installed' : 'Not installed';
      row.set_subtitle(`${langCodes} • ${formatMiB(pack.approxSizeBytes)} • ${statusText}`);
      downloadBtn.set_visible(!installed && !downloading);
      cancelBtn.set_visible(downloading);
      deleteBtn.set_visible(installed && !downloading);
      progressRow.set_visible(downloading);
      radio.set_sensitive(installed || settings.get_string('active-language-pack') === pack.id);
    };

    downloadBtn.connect('clicked', () => {
      if (packCancellable) {
        return;
      }
      const cancellable = new Gio.Cancellable();
      packCancellable = cancellable;
      activeDownloads.add(cancellable);

      errorRow.set_visible(false);
      progressBar.set_fraction(0);
      progressBar.set_text('Starting download…');
      row.set_expanded(true);
      refresh();

      void downloader
        .downloadPack(
          pack.id,
          (progress) => {
            if (disposed || cancellable.is_cancelled()) {
              return;
            }
            progressBar.set_fraction(progress.fraction);
            progressBar.set_text(formatProgressText(progress));
          },
          wrapGioCancellable(cancellable),
        )
        .then(() => {
          if (disposed) {
            return;
          }
          const installed = downloader.getInstalledPacks();
          const currentActive = settings.get_string('active-language-pack');
          if (!installed.includes(currentActive)) {
            settings.set_string('active-language-pack', pack.id);
          }
          row.set_expanded(false);
        })
        .catch((err: unknown) => {
          if (disposed || err instanceof DownloadCancelledError || cancellable.is_cancelled()) {
            return;
          }
          errorLabel.set_label(err instanceof Error ? err.message : String(err));
          errorRow.set_visible(true);
          row.set_expanded(true);
        })
        .finally(() => {
          activeDownloads.delete(cancellable);
          if (packCancellable === cancellable) {
            packCancellable = null;
          }
          if (!disposed) {
            refresh();
            syncActivePackRadios();
          }
        });
    });

    cancelBtn.connect('clicked', () => {
      packCancellable?.cancel();
    });

    deleteBtn.connect('clicked', () => {
      errorRow.set_visible(false);
      void downloader.deletePack(pack.id).finally(() => {
        if (!disposed) {
          refresh();
          syncActivePackRadios();
        }
      });
    });

    packControls.set(pack.id, { radio, refresh });
    refresh();
    return row;
  };

  for (const pack of MODEL_CATALOG) {
    packsGroup.add(buildPackRow(pack));
  }

  syncActivePackRadios();
  const activePackChangedId = settings.connect('changed::active-language-pack', () => {
    syncActivePackRadios();
    for (const ctrl of packControls.values()) {
      ctrl.refresh();
    }
  });
  registerCleanup(() => {
    settings.disconnect(activePackChangedId);
  });

  page.add(packsGroup);
  return page;
}
