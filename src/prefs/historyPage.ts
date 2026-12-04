import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import type { HistoryStore } from '../core/history.js';
import type { HistoryEntry, HistoryStatus } from '../core/types.js';
import type { PostProcessor } from '../postprocess/index.js';
import type { SecretStore } from '../postprocess/secrets.js';
import { readActivePostProcessConfig, wrapGioPostProcessCancellable } from './postProcessPage.js';

const MAX_SNIPPET_LENGTH = 80;

function copyToClipboard(text: string): void {
  const display = Gdk.Display.get_default();
  display?.get_clipboard().set(text);
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString();
}

function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '0.0s';
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatSnippet(entry: HistoryEntry): string {
  const text = (entry.processedText?.trim() || entry.rawText.trim()).replace(/\s+/g, ' ');
  if (text.length === 0) {
    return entry.status === 'transcription_failed' ? '(Transcription failed)' : '(Empty)';
  }
  if (text.length <= MAX_SNIPPET_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_SNIPPET_LENGTH - 1).trimEnd()}…`;
}

function getStatusBadgeInfo(status: HistoryStatus): { label: string; cssClass: string } {
  switch (status) {
    case 'ok':
      return { label: 'OK', cssClass: 'success' };
    case 'postprocess_failed':
      return { label: 'Post-process failed', cssClass: 'warning' };
    case 'transcription_failed':
      return { label: 'Transcription failed', cssClass: 'error' };
  }
}

export function buildHistoryPage(
  settings: Gio.Settings,
  historyStore: HistoryStore,
  secretStore: SecretStore,
  postProcessor: PostProcessor,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: 'History',
    icon_name: 'document-open-recent-symbolic',
  });

  const activeRetries = new Set<Gio.Cancellable>();
  let disposed = false;

  registerCleanup(() => {
    disposed = true;
    for (const cancellable of activeRetries) {
      cancellable.cancel();
    }
    activeRetries.clear();
  });

  // --- Storage Settings Group ---
  const storageGroup = new Adw.PreferencesGroup({
    title: 'History Storage',
  });

  const maxEntriesRow = new Adw.SpinRow({
    title: 'Maximum History Entries',
    subtitle: 'Oldest entries are trimmed automatically when this limit is exceeded',
    adjustment: new Gtk.Adjustment({
      lower: 10,
      upper: 5000,
      step_increment: 10,
      page_increment: 100,
      value: settings.get_int('history-max-entries'),
    }),
  });
  settings.bind('history-max-entries', maxEntriesRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  storageGroup.add(maxEntriesRow);

  const saveFailedAudioRow = new Adw.SwitchRow({
    title: 'Retain Failed Recording Audio',
    subtitle: 'Save the WAV clip when transcription fails so it can be inspected or retried',
  });
  settings.bind(
    'history-save-failed-audio',
    saveFailedAudioRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  storageGroup.add(saveFailedAudioRow);

  page.add(storageGroup);

  // --- History Entries Group ---
  const entriesGroup = new Adw.PreferencesGroup({
    title: 'Recent Transcriptions',
    description: 'Search, copy, retry post-processing, or remove past transcriptions.',
  });

  const headerActions = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 6,
    valign: Gtk.Align.CENTER,
  });

  const refreshBtn = new Gtk.Button({
    icon_name: 'view-refresh-symbolic',
    tooltip_text: 'Refresh history from disk',
    css_classes: ['flat'],
  });
  const clearAllBtn = new Gtk.Button({
    label: 'Clear All',
    css_classes: ['destructive-action'],
  });
  headerActions.append(refreshBtn);
  headerActions.append(clearAllBtn);
  entriesGroup.set_header_suffix(headerActions);

  const searchEntry = new Gtk.SearchEntry({
    placeholder_text: 'Search raw text, processed text, or errors…',
    hexpand: true,
    margin_bottom: 12,
  });
  entriesGroup.add(searchEntry);

  const listBox = new Gtk.ListBox({
    selection_mode: Gtk.SelectionMode.NONE,
    css_classes: ['boxed-list'],
  });
  entriesGroup.add(listBox);
  page.add(entriesGroup);

  const clearListBox = (): void => {
    let child = listBox.get_first_child();
    while (child !== null) {
      const next = child.get_next_sibling();
      listBox.remove(child);
      child = next;
    }
  };

  const renderEntries = (reloadFromDisk: boolean): void => {
    if (reloadFromDisk) {
      historyStore.load();
    }

    const query = searchEntry.get_text();
    const entries = historyStore.search(query);
    const totalCount = historyStore.search('').length;
    clearAllBtn.set_sensitive(totalCount > 0);

    clearListBox();

    if (entries.length === 0) {
      const emptyRow = new Adw.ActionRow({
        title: query.trim().length > 0 ? 'No matching transcriptions' : 'No transcription history',
        subtitle:
          query.trim().length > 0
            ? 'Try a different search term.'
            : 'Completed and failed dictation attempts will appear here.',
        activatable: false,
      });
      listBox.append(emptyRow);
      return;
    }

    for (const entry of entries) {
      listBox.append(buildEntryRow(entry));
    }
  };

  const buildEntryRow = (entry: HistoryEntry): Adw.ExpanderRow => {
    const langMeta = entry.detectedLanguage
      ? `${entry.languagePack} (${entry.detectedLanguage})`
      : entry.languagePack;
    const subtitle = `${formatTimestamp(entry.timestamp)} • ${formatDuration(entry.durationMs)} • ${langMeta}`;

    const row = new Adw.ExpanderRow({
      title: formatSnippet(entry),
      subtitle,
      use_markup: false,
    });

    const badgeInfo = getStatusBadgeInfo(entry.status);
    const badge = new Gtk.Label({
      label: badgeInfo.label,
      valign: Gtk.Align.CENTER,
      css_classes: ['caption', badgeInfo.cssClass],
    });
    row.add_suffix(badge);

    const detailBox = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL,
      spacing: 10,
      margin_top: 10,
      margin_bottom: 10,
      margin_start: 12,
      margin_end: 12,
    });

    if (entry.processedText && entry.processedText.trim().length > 0) {
      detailBox.append(
        new Gtk.Label({
          label: 'Processed Text',
          xalign: 0,
          css_classes: ['caption-heading', 'dim-label'],
        }),
      );
      detailBox.append(
        new Gtk.Label({
          label: entry.processedText,
          xalign: 0,
          wrap: true,
          selectable: true,
        }),
      );
    }

    detailBox.append(
      new Gtk.Label({
        label: 'Raw Text',
        xalign: 0,
        css_classes: ['caption-heading', 'dim-label'],
      }),
    );
    detailBox.append(
      new Gtk.Label({
        label: entry.rawText.length > 0 ? entry.rawText : '(Empty)',
        xalign: 0,
        wrap: true,
        selectable: true,
      }),
    );

    if (entry.error && entry.error.trim().length > 0) {
      detailBox.append(
        new Gtk.Label({
          label: `Error: ${entry.error}`,
          xalign: 0,
          wrap: true,
          selectable: true,
          css_classes: ['error'],
        }),
      );
    }

    const actionsBox = new Gtk.Box({
      orientation: Gtk.Orientation.HORIZONTAL,
      spacing: 6,
      margin_top: 4,
    });

    if (entry.processedText && entry.processedText.trim().length > 0) {
      const copyProcessedBtn = new Gtk.Button({
        label: 'Copy Processed',
      });
      copyProcessedBtn.connect('clicked', () => {
        copyToClipboard(entry.processedText!);
      });
      actionsBox.append(copyProcessedBtn);
    }

    const copyRawBtn = new Gtk.Button({
      label: 'Copy Raw',
      sensitive: entry.rawText.trim().length > 0,
    });
    copyRawBtn.connect('clicked', () => {
      copyToClipboard(entry.rawText);
    });
    actionsBox.append(copyRawBtn);

    const retryBtn = new Gtk.Button({
      label: 'Retry Post-Processing',
      sensitive: entry.rawText.trim().length > 0,
    });
    const retrySpinner = new Gtk.Spinner({
      valign: Gtk.Align.CENTER,
      visible: false,
    });

    retryBtn.connect('clicked', () => {
      const cancellable = new Gio.Cancellable();
      activeRetries.add(cancellable);

      retryBtn.set_sensitive(false);
      retrySpinner.set_visible(true);
      retrySpinner.start();

      void readActivePostProcessConfig(settings, secretStore)
        .then(async (config) => {
          if (disposed || cancellable.is_cancelled()) {
            return;
          }
          try {
            const processed = await postProcessor.process(
              entry.rawText,
              config,
              wrapGioPostProcessCancellable(cancellable),
            );
            if (disposed || cancellable.is_cancelled()) {
              return;
            }
            historyStore.load();
            historyStore.update(entry.id, {
              processedText: processed,
              status: 'ok',
              provider: config.provider,
              thinkingLevel: config.thinkingLevel,
              error: undefined,
            });
          } catch (err: unknown) {
            if (disposed || cancellable.is_cancelled()) {
              return;
            }
            historyStore.load();
            historyStore.update(entry.id, {
              status: 'postprocess_failed',
              provider: config.provider,
              thinkingLevel: config.thinkingLevel,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .finally(() => {
          activeRetries.delete(cancellable);
          if (!disposed) {
            retrySpinner.stop();
            retrySpinner.set_visible(false);
            renderEntries(false);
          }
        });
    });

    actionsBox.append(retryBtn);
    actionsBox.append(retrySpinner);

    const deleteBtn = new Gtk.Button({
      icon_name: 'user-trash-symbolic',
      tooltip_text: 'Delete entry',
      css_classes: ['destructive-action', 'flat'],
      hexpand: true,
      halign: Gtk.Align.END,
    });
    deleteBtn.connect('clicked', () => {
      historyStore.load();
      historyStore.remove(entry.id);
      renderEntries(false);
    });
    actionsBox.append(deleteBtn);

    detailBox.append(actionsBox);

    const detailRow = new Adw.PreferencesRow({
      activatable: false,
      child: detailBox,
    });
    row.add_row(detailRow);

    return row;
  };

  searchEntry.connect('search-changed', () => {
    renderEntries(false);
  });

  refreshBtn.connect('clicked', () => {
    renderEntries(true);
  });

  clearAllBtn.connect('clicked', () => {
    historyStore.clear();
    renderEntries(false);
  });

  renderEntries(true);

  return page;
}
