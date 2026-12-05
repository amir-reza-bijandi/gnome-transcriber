import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import type { HistoryStore } from '../core/history.js';
import { SETTINGS_GROUPS } from '../core/settingsKeys.js';
import { createGroupResetButton } from './resetHelpers.js';
import {
  formatHistoryProviderMeta,
  getHistoryBadge,
  getHistoryPostProcessAction,
} from '../core/historyPresentation.js';
import type { HistoryEntry } from '../core/types.js';
import type { PostProcessor } from '../postprocess/index.js';
import type { SecretStore } from '../postprocess/secrets.js';
import { readActivePostProcessConfig, wrapGioPostProcessCancellable } from './postProcessPage.js';

const MAX_SNIPPET_LENGTH = 80;
const MIN_TEXT_PANE_HEIGHT = 120;
const MAX_TEXT_PANE_HEIGHT = 260;
const COPY_FEEDBACK_MS = 1500;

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

interface PaneCopyOptions {
  tooltip: string;
  onCopy: () => void;
  scheduleReset: (delayMs: number, cb: () => void) => number;
  cancelReset: (id: number) => void;
}

function buildBoundedTextPane(title: string, text: string, copyOptions?: PaneCopyOptions): Gtk.Box {
  const column = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 4,
    hexpand: true,
  });

  const headerRow = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 6,
    hexpand: true,
  });

  headerRow.append(
    new Gtk.Label({
      label: title,
      xalign: 0,
      hexpand: true,
      valign: Gtk.Align.CENTER,
      css_classes: ['caption-heading', 'dim-label'],
    }),
  );

  if (copyOptions && text.trim().length > 0) {
    const copyBtn = new Gtk.Button({
      icon_name: 'edit-copy-symbolic',
      tooltip_text: copyOptions.tooltip,
      valign: Gtk.Align.CENTER,
      css_classes: ['flat'],
    });

    let feedbackTimerId: number | null = null;
    copyBtn.connect('clicked', () => {
      copyOptions.onCopy();
      copyBtn.set_icon_name('object-select-symbolic');
      if (feedbackTimerId !== null) {
        copyOptions.cancelReset(feedbackTimerId);
      }
      feedbackTimerId = copyOptions.scheduleReset(COPY_FEEDBACK_MS, () => {
        feedbackTimerId = null;
        copyBtn.set_icon_name('edit-copy-symbolic');
      });
    });

    headerRow.append(copyBtn);
  }

  column.append(headerRow);

  const textLabel = new Gtk.Label({
    label: text.length > 0 ? text : '(Empty)',
    xalign: 0,
    yalign: 0,
    wrap: true,
    selectable: true,
    margin_top: 8,
    margin_bottom: 8,
    margin_start: 10,
    margin_end: 10,
  });

  const scrolled = new Gtk.ScrolledWindow({
    hscrollbar_policy: Gtk.PolicyType.NEVER,
    vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
    propagate_natural_height: true,
    min_content_height: MIN_TEXT_PANE_HEIGHT,
    max_content_height: MAX_TEXT_PANE_HEIGHT,
    hexpand: true,
    child: textLabel,
  });

  const card = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    overflow: Gtk.Overflow.HIDDEN,
    css_classes: ['card'],
  });
  card.append(scrolled);
  column.append(card);

  return column;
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
    icon_name: 'view-list-symbolic',
  });

  const activeRetries = new Set<Gio.Cancellable>();
  const activeTimers = new Set<number>();
  let disposed = false;

  const clearActiveTimers = (): void => {
    for (const id of activeTimers) {
      GLib.Source.remove(id);
    }
    activeTimers.clear();
  };

  const scheduleReset = (delayMs: number, cb: () => void): number => {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
      activeTimers.delete(id);
      if (!disposed) {
        cb();
      }
      return GLib.SOURCE_REMOVE;
    });
    activeTimers.add(id);
    return id;
  };

  const cancelReset = (id: number): void => {
    if (activeTimers.delete(id)) {
      GLib.Source.remove(id);
    }
  };

  registerCleanup(() => {
    disposed = true;
    clearActiveTimers();
    for (const cancellable of activeRetries) {
      cancellable.cancel();
    }
    activeRetries.clear();
  });

  // --- Storage Settings Group ---
  const storageGroup = new Adw.PreferencesGroup({
    title: 'Storage',
  });
  storageGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.history,
      { tooltip: 'Reset history storage settings to defaults' },
      registerCleanup,
    ),
  );

  const maxEntriesRow = new Adw.SpinRow({
    title: 'Maximum History Entries',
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

  page.add(storageGroup);

  // --- History Entries Group ---
  const entriesGroup = new Adw.PreferencesGroup({
    title: 'Recent Transcriptions',
  });

  const headerActions = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 6,
    valign: Gtk.Align.CENTER,
  });

  const refreshBtn = new Gtk.Button({
    icon_name: 'view-refresh-symbolic',
    tooltip_text: 'Refresh history',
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
    placeholder_text: 'Search transcriptions…',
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
    clearActiveTimers();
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
    const subtitleParts = [
      formatTimestamp(entry.timestamp),
      formatDuration(entry.durationMs),
      langMeta,
    ];
    const providerMeta = formatHistoryProviderMeta(entry);
    if (providerMeta) {
      subtitleParts.push(providerMeta);
    }

    const row = new Adw.ExpanderRow({ use_markup: false });
    row.set_title(formatSnippet(entry));
    row.set_subtitle(subtitleParts.join(' • '));

    const badgeInfo = getHistoryBadge(entry);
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

    const hasProcessed = Boolean(entry.processedText && entry.processedText.trim().length > 0);

    const makeCopyOptions = (tooltip: string, text: string): PaneCopyOptions => ({
      tooltip,
      onCopy: () => copyToClipboard(text),
      scheduleReset,
      cancelReset,
    });

    if (hasProcessed) {
      const columnsBox = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 12,
        homogeneous: true,
        hexpand: true,
      });
      columnsBox.append(
        buildBoundedTextPane(
          'Processed',
          entry.processedText!,
          makeCopyOptions('Copy processed text', entry.processedText!),
        ),
      );
      columnsBox.append(
        buildBoundedTextPane('Raw', entry.rawText, makeCopyOptions('Copy raw text', entry.rawText)),
      );
      detailBox.append(columnsBox);
    } else if (entry.rawText.trim().length > 0) {
      detailBox.append(
        buildBoundedTextPane('Raw', entry.rawText, makeCopyOptions('Copy raw text', entry.rawText)),
      );
    }

    if (entry.status === 'postprocess_failed') {
      const metaDetail = providerMeta ? ` (${providerMeta})` : '';
      detailBox.append(
        new Gtk.Label({
          label: `Transcription succeeded, but post-processing failed${metaDetail}.`,
          xalign: 0,
          wrap: true,
          css_classes: ['caption', 'warning'],
        }),
      );
    }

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

    const ppAction = getHistoryPostProcessAction(entry);
    if (ppAction.visible) {
      const retryBtn = new Gtk.Button({
        label: ppAction.label,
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

        void (async () => {
          let config: Awaited<ReturnType<typeof readActivePostProcessConfig>> | null = null;
          try {
            config = await readActivePostProcessConfig(settings, secretStore);
            if (disposed || cancellable.is_cancelled()) {
              return;
            }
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
              model: config.model,
              ...(config.providerPresetName
                ? { providerPresetName: config.providerPresetName }
                : {}),
              ...(config.promptPresetName ? { promptPresetName: config.promptPresetName } : {}),
              ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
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
              ...(config
                ? {
                    provider: config.provider,
                    model: config.model,
                    ...(config.providerPresetName
                      ? { providerPresetName: config.providerPresetName }
                      : {}),
                    ...(config.promptPresetName
                      ? { promptPresetName: config.promptPresetName }
                      : {}),
                    ...(config.translatedTo ? { translatedTo: config.translatedTo } : {}),
                    thinkingLevel: config.thinkingLevel,
                  }
                : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            activeRetries.delete(cancellable);
            if (!disposed) {
              retrySpinner.stop();
              retrySpinner.set_visible(false);
              renderEntries(false);
            }
          }
        })();
      });

      actionsBox.append(retryBtn);
      actionsBox.append(retrySpinner);
    }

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
