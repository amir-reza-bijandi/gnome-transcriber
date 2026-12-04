import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { getLanguagePackById } from '../core/catalog.js';
import type { HistoryEntry, LanguageMode, SessionState } from '../core/types.js';

const MAX_RECENT_HISTORY = 5;
const MAX_HISTORY_LABEL_LENGTH = 48;

const PANEL_STATE_CLASSES = [
  'transcriber-panel-idle',
  'transcriber-panel-recording',
  'transcriber-panel-transcribing',
  'transcriber-panel-postprocessing',
  'transcriber-panel-outputting',
  'transcriber-panel-error',
] as const;

export interface PanelIndicatorOptions {
  settings: Gio.Settings;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onCancel?: () => void;
  onOpenPreferences: () => void;
  getInstalledPacks?: () => readonly string[];
  getRecentHistory?: () => readonly HistoryEntry[];
  onCopyHistoryEntry?: (entry: HistoryEntry) => void;
}

function formatPackLabel(packId: string): string {
  const meta = getLanguagePackById(packId);
  return meta ? meta.name : packId;
}

function formatHistoryPreview(entry: HistoryEntry): string {
  const text = (entry.processedText?.trim() || entry.rawText.trim()).replace(/\s+/g, ' ');
  if (text.length === 0) {
    return entry.status === 'transcription_failed' ? '(Failed transcription)' : '(Empty)';
  }
  if (text.length <= MAX_HISTORY_LABEL_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_HISTORY_LABEL_LENGTH - 1).trimEnd()}…`;
}

function getCopyableText(entry: HistoryEntry): string {
  return entry.processedText?.trim() || entry.rawText.trim();
}

export const PanelIndicator = GObject.registerClass(
  {
    GTypeName: 'TranscriberPanelIndicator',
  },
  class PanelIndicator extends PanelMenu.Button {
    private readonly _settings: Gio.Settings;
    private readonly _onStartRecording: () => void;
    private readonly _onStopRecording: () => void;
    private readonly _onCancel?: () => void;
    private readonly _onOpenPreferences: () => void;
    private readonly _getInstalledPacks?: () => readonly string[];
    private readonly _getRecentHistory?: () => readonly HistoryEntry[];
    private readonly _onCopyHistoryEntry?: (entry: HistoryEntry) => void;

    private readonly _icon: St.Icon;
    private readonly _recordItem: PopupMenu.PopupMenuItem;
    private readonly _languageSubMenu: PopupMenu.PopupSubMenuMenuItem;
    private readonly _postProcessSwitch: PopupMenu.PopupSwitchMenuItem;
    private readonly _historySection: PopupMenu.PopupMenuSection;
    private readonly _prefsItem: PopupMenu.PopupMenuItem;

    private readonly _settingsSignalIds: number[] = [];
    private _menuOpenSignalId: number | null = null;
    private _recordActivateId: number | null = null;
    private _postProcessToggleId: number | null = null;
    private _prefsActivateId: number | null = null;

    private _state: SessionState = 'IDLE';
    private _installedPacks: readonly string[] = [];
    private _historyEntries: readonly HistoryEntry[] = [];
    private _syncingPostProcess = false;
    private _destroyed = false;

    constructor(options: PanelIndicatorOptions) {
      super(0.0, 'Transcriber', false);

      this._settings = options.settings;
      this._onStartRecording = options.onStartRecording;
      this._onStopRecording = options.onStopRecording;
      this._onCancel = options.onCancel;
      this._onOpenPreferences = options.onOpenPreferences;
      this._getInstalledPacks = options.getInstalledPacks;
      this._getRecentHistory = options.getRecentHistory;
      this._onCopyHistoryEntry = options.onCopyHistoryEntry;

      this._icon = new St.Icon({
        icon_name: 'audio-input-microphone-symbolic',
        style_class: 'system-status-icon transcriber-panel-icon transcriber-panel-idle',
      });
      this.add_child(this._icon);

      this._recordItem = new PopupMenu.PopupMenuItem('Start Recording');
      this._recordActivateId = this._recordItem.connect('activate', () => {
        this._handleRecordAction();
      });

      this._languageSubMenu = new PopupMenu.PopupSubMenuMenuItem('Language');

      const postProcessEnabled = this._settings.get_boolean('postprocess-enabled');
      this._postProcessSwitch = new PopupMenu.PopupSwitchMenuItem(
        'Post-Processing',
        postProcessEnabled,
      );
      this._postProcessToggleId = this._postProcessSwitch.connect('toggled', (_item, toggled) => {
        if (this._syncingPostProcess) {
          return;
        }
        this._settings.set_boolean('postprocess-enabled', toggled);
      });

      this._historySection = new PopupMenu.PopupMenuSection();

      this._prefsItem = new PopupMenu.PopupMenuItem('Preferences…');
      this._prefsActivateId = this._prefsItem.connect('activate', () => {
        this._onOpenPreferences();
      });

      if (this.menu instanceof PopupMenu.PopupMenu) {
        this.menu.addMenuItem(this._recordItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._languageSubMenu);
        this.menu.addMenuItem(this._postProcessSwitch);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Recent History'));
        this.menu.addMenuItem(this._historySection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._prefsItem);

        this._menuOpenSignalId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
          if (isOpen && !this._destroyed) {
            this._refreshDynamicSections();
          }
        });
      }

      this._settingsSignalIds.push(
        this._settings.connect('changed::language-mode', () => {
          this._rebuildLanguageMenu();
        }),
        this._settings.connect('changed::active-language-pack', () => {
          this._rebuildLanguageMenu();
        }),
        this._settings.connect('changed::postprocess-enabled', () => {
          this._syncPostProcessSwitch();
        }),
      );

      this._refreshDynamicSections();
      this.setState('IDLE');
    }

    setState(state: SessionState): void {
      if (this._destroyed) {
        return;
      }

      this._state = state;
      for (const cls of PANEL_STATE_CLASSES) {
        this._icon.remove_style_class_name(cls);
      }

      switch (state) {
        case 'IDLE':
          this._icon.icon_name = 'audio-input-microphone-symbolic';
          this._icon.add_style_class_name('transcriber-panel-idle');
          this._recordItem.label.text = 'Start Recording';
          this._recordItem.setSensitive(true);
          break;
        case 'RECORDING':
          this._icon.icon_name = 'media-record-symbolic';
          this._icon.add_style_class_name('transcriber-panel-recording');
          this._recordItem.label.text = 'Stop Recording';
          this._recordItem.setSensitive(true);
          break;
        case 'TRANSCRIBING':
          this._icon.icon_name = 'emblem-synchronizing-symbolic';
          this._icon.add_style_class_name('transcriber-panel-transcribing');
          this._recordItem.label.text = this._onCancel ? 'Cancel Transcription' : 'Transcribing…';
          this._recordItem.setSensitive(Boolean(this._onCancel));
          break;
        case 'POST_PROCESSING':
          this._icon.icon_name = 'document-edit-symbolic';
          this._icon.add_style_class_name('transcriber-panel-postprocessing');
          this._recordItem.label.text = this._onCancel
            ? 'Cancel Post-Processing'
            : 'Post-Processing…';
          this._recordItem.setSensitive(Boolean(this._onCancel));
          break;
        case 'OUTPUTTING':
          this._icon.icon_name = 'object-select-symbolic';
          this._icon.add_style_class_name('transcriber-panel-outputting');
          this._recordItem.label.text = 'Outputting…';
          this._recordItem.setSensitive(false);
          break;
        case 'ERROR':
          this._icon.icon_name = 'dialog-error-symbolic';
          this._icon.add_style_class_name('transcriber-panel-error');
          this._recordItem.label.text = 'Start Recording';
          this._recordItem.setSensitive(true);
          break;
      }
    }

    setInstalledPacks(packIds: readonly string[]): void {
      if (this._destroyed) {
        return;
      }
      this._installedPacks = [...packIds];
      this._rebuildLanguageMenu();
    }

    setHistory(entries: readonly HistoryEntry[]): void {
      if (this._destroyed) {
        return;
      }
      this._historyEntries = [...entries];
      this._rebuildHistorySection();
    }

    override destroy(): void {
      if (this._destroyed) {
        return;
      }
      this._destroyed = true;

      for (const id of this._settingsSignalIds) {
        this._settings.disconnect(id);
      }
      this._settingsSignalIds.length = 0;

      if (this._menuOpenSignalId !== null && this.menu instanceof PopupMenu.PopupMenu) {
        this.menu.disconnect(this._menuOpenSignalId);
        this._menuOpenSignalId = null;
      }
      if (this._recordActivateId !== null) {
        this._recordItem.disconnect(this._recordActivateId);
        this._recordActivateId = null;
      }
      if (this._postProcessToggleId !== null) {
        this._postProcessSwitch.disconnect(this._postProcessToggleId);
        this._postProcessToggleId = null;
      }
      if (this._prefsActivateId !== null) {
        this._prefsItem.disconnect(this._prefsActivateId);
        this._prefsActivateId = null;
      }

      for (const [role, indicator] of Object.entries(Main.panel.statusArea)) {
        if (indicator === this) {
          delete Main.panel.statusArea[role];
          break;
        }
      }

      super.destroy();
    }

    private _handleRecordAction(): void {
      if (this._state === 'IDLE' || this._state === 'ERROR') {
        this._onStartRecording();
      } else if (this._state === 'RECORDING') {
        this._onStopRecording();
      } else if (
        (this._state === 'TRANSCRIBING' || this._state === 'POST_PROCESSING') &&
        this._onCancel
      ) {
        this._onCancel();
      }
    }

    private _refreshDynamicSections(): void {
      if (this._getInstalledPacks) {
        this._installedPacks = [...this._getInstalledPacks()];
      }
      if (this._getRecentHistory) {
        this._historyEntries = [...this._getRecentHistory()];
      }
      this._rebuildLanguageMenu();
      this._rebuildHistorySection();
      this._syncPostProcessSwitch();
    }

    private _syncPostProcessSwitch(): void {
      if (this._destroyed) {
        return;
      }
      const enabled = this._settings.get_boolean('postprocess-enabled');
      this._syncingPostProcess = true;
      try {
        this._postProcessSwitch.setToggleState(enabled);
      } finally {
        this._syncingPostProcess = false;
      }
    }

    private _rebuildLanguageMenu(): void {
      if (this._destroyed) {
        return;
      }

      const mode = this._getLanguageMode();
      const activePack = this._settings.get_string('active-language-pack');
      const summary = mode === 'auto' ? 'Auto-detect' : formatPackLabel(activePack);
      this._languageSubMenu.label.text = `Language: ${summary}`;

      this._languageSubMenu.menu.removeAll();

      const autoItem = new PopupMenu.PopupMenuItem('Auto-detect (tinylid)');
      autoItem.setOrnament(mode === 'auto' ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
      autoItem.connect('activate', () => {
        this._settings.set_string('language-mode', 'auto');
      });
      this._languageSubMenu.menu.addMenuItem(autoItem);

      const packIds = this._installedPacks.length > 0 ? this._installedPacks : [activePack];
      const uniquePackIds = [...new Set(packIds.filter((id) => id.trim().length > 0))];

      if (uniquePackIds.length > 0) {
        this._languageSubMenu.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        for (const packId of uniquePackIds) {
          const item = new PopupMenu.PopupMenuItem(formatPackLabel(packId));
          const isSelected = mode === 'pinned' && activePack === packId;
          item.setOrnament(isSelected ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
          item.connect('activate', () => {
            this._settings.set_string('language-mode', 'pinned');
            this._settings.set_string('active-language-pack', packId);
          });
          this._languageSubMenu.menu.addMenuItem(item);
        }
      }
    }

    private _rebuildHistorySection(): void {
      if (this._destroyed) {
        return;
      }

      this._historySection.removeAll();

      const recent = this._historyEntries.slice(0, MAX_RECENT_HISTORY);
      if (recent.length === 0) {
        const emptyItem = new PopupMenu.PopupMenuItem('No recent transcriptions', {
          reactive: false,
          can_focus: false,
          style_class: 'transcriber-menu-empty',
        });
        this._historySection.addMenuItem(emptyItem);
        return;
      }

      for (const entry of recent) {
        const copyable = getCopyableText(entry);
        const item = new PopupMenu.PopupMenuItem(formatHistoryPreview(entry));
        if (copyable.length === 0) {
          item.setSensitive(false);
        } else {
          item.connect('activate', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, copyable);
            this._onCopyHistoryEntry?.(entry);
          });
        }
        this._historySection.addMenuItem(item);
      }
    }

    private _getLanguageMode(): LanguageMode {
      return this._settings.get_string('language-mode') === 'auto' ? 'auto' : 'pinned';
    }
  },
);

export type PanelIndicatorInstance = InstanceType<typeof PanelIndicator>;
