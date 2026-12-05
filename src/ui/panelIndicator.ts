import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Animation from 'resource:///org/gnome/shell/ui/animation.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { getLanguagePackById } from '../core/catalog.js';
import type { HistoryEntry, LanguageMode, SessionState } from '../core/types.js';
import { mergePromptPresets } from '../postprocess/presets.js';
import { ensureProviderPresets } from '../postprocess/providerPresets.js';
import {
  QUICK_TRANSLATION_LANGUAGES,
  resolveTranslationLanguage,
} from '../postprocess/translationLanguages.js';

const MAX_RECENT_HISTORY = 5;
const MAX_HISTORY_LABEL_LENGTH = 44;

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

function formatRecordingElapsed(elapsedSec: number): string {
  const clamped = Math.max(0, Math.floor(elapsedSec));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatShortcutHint(accel: string): string {
  const trimmed = accel.trim();
  if (trimmed.length === 0) {
    return '';
  }

  const parts: string[] = [];
  let rest = trimmed;
  const modPattern = /^<([^>]+)>/;
  let match = modPattern.exec(rest);
  while (match) {
    const rawMod = match[1]?.toLowerCase() ?? '';
    switch (rawMod) {
      case 'control':
      case 'primary':
        parts.push('Ctrl');
        break;
      case 'shift':
        parts.push('Shift');
        break;
      case 'alt':
      case 'mod1':
        parts.push('Alt');
        break;
      case 'super':
      case 'meta':
      case 'mod4':
        parts.push('Super');
        break;
      default:
        if (rawMod.length > 0) {
          parts.push(rawMod[0]!.toUpperCase() + rawMod.slice(1));
        }
        break;
    }
    rest = rest.slice(match[0].length);
    match = modPattern.exec(rest);
  }

  if (rest.length > 0) {
    const keyLabel =
      rest.length === 1 ? rest.toUpperCase() : rest[0]!.toUpperCase() + rest.slice(1);
    parts.push(keyLabel);
  }

  return parts.join('+');
}

function formatRelativeAge(timestamp: string): string {
  const parsedMs = Date.parse(timestamp);
  if (!Number.isFinite(parsedMs)) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - parsedMs) / 1000));
  if (diffSec < 60) {
    return 'now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return `${diffHours}h`;
  }
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d`;
}

function disableSubMenuAnimation(subMenuItem: PopupMenu.PopupSubMenuMenuItem): void {
  const subMenu = subMenuItem.menu;
  const origOpen = subMenu.open.bind(subMenu);
  const origClose = subMenu.close.bind(subMenu);
  subMenu.open = () => {
    origOpen(BoxPointer.PopupAnimation.NONE);
  };
  subMenu.close = () => {
    origClose(BoxPointer.PopupAnimation.NONE);
  };
}

class PanelIndicatorImpl extends PanelMenu.Button {
  private readonly _settings: Gio.Settings;
  private readonly _onStartRecording: () => void;
  private readonly _onStopRecording: () => void;
  private readonly _onCancel?: () => void;
  private readonly _onOpenPreferences: () => void;
  private readonly _getInstalledPacks?: () => readonly string[];
  private readonly _getRecentHistory?: () => readonly HistoryEntry[];
  private readonly _onCopyHistoryEntry?: (entry: HistoryEntry) => void;

  private readonly _panelBox: St.BoxLayout;
  private readonly _idleBox: St.BoxLayout;
  private readonly _icon: St.Icon;
  private readonly _badgeSeparator: St.Widget;
  private readonly _refineBadge: St.Icon;
  private readonly _translateBadge: St.Icon;
  private readonly _spinner: Animation.Spinner;
  private readonly _recordingPill: St.BoxLayout;
  private readonly _recordingTimeLabel: St.Label;
  private readonly _recordItem: PopupMenu.PopupImageMenuItem;
  private readonly _shortcutHintLabel: St.Label;
  private readonly _languageSubMenu: PopupMenu.PopupSubMenuMenuItem;
  private readonly _postProcessSwitch: PopupMenu.PopupSwitchMenuItem;
  private readonly _translateSwitch: PopupMenu.PopupSwitchMenuItem;
  private readonly _translateLangSubMenu: PopupMenu.PopupSubMenuMenuItem;
  private readonly _promptPresetSubMenu: PopupMenu.PopupSubMenuMenuItem;
  private readonly _providerPresetSubMenu: PopupMenu.PopupSubMenuMenuItem;
  private readonly _historySection: PopupMenu.PopupMenuSection;
  private readonly _prefsItem: PopupMenu.PopupImageMenuItem;

  private readonly _settingsSignalIds: number[] = [];
  private _menuOpenSignalId: number | null = null;
  private _capturedEventId: number | null = null;
  private _recordActivateId: number | null = null;
  private _postProcessToggleId: number | null = null;
  private _translateToggleId: number | null = null;
  private _prefsActivateId: number | null = null;
  private _recordingTimerId: number | null = null;
  private _recordingStartedUs = 0;

  private _state: SessionState = 'IDLE';
  private _installedPacks: readonly string[] = [];
  private _historyEntries: readonly HistoryEntry[] = [];
  private _syncingPostProcess = false;
  private _syncingTranslate = false;
  private _destroyed = false;

  constructor(options: PanelIndicatorOptions) {
    super(0.5, 'Transcriber', false);

    this._settings = options.settings;
    this._onStartRecording = options.onStartRecording;
    this._onStopRecording = options.onStopRecording;
    this._onCancel = options.onCancel;
    this._onOpenPreferences = options.onOpenPreferences;
    this._getInstalledPacks = options.getInstalledPacks;
    this._getRecentHistory = options.getRecentHistory;
    this._onCopyHistoryEntry = options.onCopyHistoryEntry;

    this._panelBox = new St.BoxLayout({
      vertical: false,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._idleBox = new St.BoxLayout({
      vertical: false,
      style_class: 'transcriber-panel-idle-box',
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._icon = new St.Icon({
      icon_name: 'audio-input-microphone-symbolic',
      style_class: 'system-status-icon transcriber-panel-icon',
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._idleBox.add_child(this._icon);

    this._badgeSeparator = new St.Widget({
      style_class: 'transcriber-panel-separator',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this._idleBox.add_child(this._badgeSeparator);

    this._refineBadge = new St.Icon({
      icon_name: 'star-new-symbolic',
      style_class: 'system-status-icon transcriber-panel-badge',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this._idleBox.add_child(this._refineBadge);

    this._translateBadge = new St.Icon({
      icon_name: 'preferences-desktop-locale-symbolic',
      style_class: 'system-status-icon transcriber-panel-badge',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this._idleBox.add_child(this._translateBadge);

    this._panelBox.add_child(this._idleBox);

    this._spinner = new Animation.Spinner(16, {
      animate: false,
      hideOnStop: true,
    });
    this._spinner.y_align = Clutter.ActorAlign.CENTER;
    this._spinner.add_style_class_name('system-status-icon');
    this._panelBox.add_child(this._spinner);

    this._recordingPill = new St.BoxLayout({
      visible: false,
    });
    this._recordingTimeLabel = new St.Label({
      text: '0:00',
      y_align: Clutter.ActorAlign.CENTER,
    });
    const stopIcon = new St.Icon({
      icon_name: 'screencast-stop-symbolic',
    });
    this._recordingPill.add_child(this._recordingTimeLabel);
    this._recordingPill.add_child(stopIcon);
    this._panelBox.add_child(this._recordingPill);

    this.add_child(this._panelBox);

    this._capturedEventId = this.connect('captured-event', (_actor, event: Clutter.Event) => {
      if (this._destroyed || this._state !== 'RECORDING') {
        return Clutter.EVENT_PROPAGATE;
      }
      const type = event.type();
      if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
        if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() !== 1) {
          return Clutter.EVENT_PROPAGATE;
        }
        if (this.menu instanceof PopupMenu.PopupMenu) {
          this.menu.close(BoxPointer.PopupAnimation.NONE);
        }
        this._onStopRecording();
        return Clutter.EVENT_STOP;
      }
      return Clutter.EVENT_PROPAGATE;
    });

    this._recordItem = new PopupMenu.PopupImageMenuItem(
      'Start Recording',
      'audio-input-microphone-symbolic',
    );
    this._shortcutHintLabel = new St.Label({
      text: '',
      style_class: 'transcriber-menu-meta',
      x_expand: true,
      x_align: Clutter.ActorAlign.END,
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this._recordItem.add_child(this._shortcutHintLabel);
    this._recordActivateId = this._recordItem.connect('activate', () => {
      this._handleRecordAction();
    });

    this._languageSubMenu = new PopupMenu.PopupSubMenuMenuItem('Language');
    disableSubMenuAnimation(this._languageSubMenu);

    const postProcessEnabled = this._settings.get_boolean('postprocess-enabled');
    this._postProcessSwitch = new PopupMenu.PopupSwitchMenuItem('Refining', postProcessEnabled);
    this._postProcessToggleId = this._postProcessSwitch.connect('toggled', (_item, toggled) => {
      if (this._syncingPostProcess) {
        return;
      }
      this._settings.set_boolean('postprocess-enabled', toggled);
    });

    const translateEnabled = this._settings.get_boolean('postprocess-translate-enabled');
    this._translateSwitch = new PopupMenu.PopupSwitchMenuItem('Translation', translateEnabled);
    this._translateToggleId = this._translateSwitch.connect('toggled', (_item, toggled) => {
      if (this._syncingTranslate) {
        return;
      }
      this._settings.set_boolean('postprocess-translate-enabled', toggled);
    });

    this._translateLangSubMenu = new PopupMenu.PopupSubMenuMenuItem('Translate To');
    disableSubMenuAnimation(this._translateLangSubMenu);

    this._promptPresetSubMenu = new PopupMenu.PopupSubMenuMenuItem('Prompt Preset');
    disableSubMenuAnimation(this._promptPresetSubMenu);
    this._providerPresetSubMenu = new PopupMenu.PopupSubMenuMenuItem('Provider');
    disableSubMenuAnimation(this._providerPresetSubMenu);

    this._historySection = new PopupMenu.PopupMenuSection();

    this._prefsItem = new PopupMenu.PopupImageMenuItem(
      'Preferences…',
      'preferences-system-symbolic',
    );
    this._prefsActivateId = this._prefsItem.connect('activate', () => {
      this._onOpenPreferences();
    });

    if (this.menu instanceof PopupMenu.PopupMenu) {
      this.menu.box.add_style_class_name('transcriber-panel-menu');
      this.menu.addMenuItem(this._recordItem);
      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      this.menu.addMenuItem(this._postProcessSwitch);
      this.menu.addMenuItem(this._translateSwitch);
      this.menu.addMenuItem(this._translateLangSubMenu);
      this.menu.addMenuItem(this._languageSubMenu);
      this.menu.addMenuItem(this._promptPresetSubMenu);
      this.menu.addMenuItem(this._providerPresetSubMenu);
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
      this._settings.connect('changed::record-hotkey', () => {
        this._syncShortcutHint();
      }),
      this._settings.connect('changed::language-mode', () => {
        this._rebuildLanguageMenu();
      }),
      this._settings.connect('changed::active-language-pack', () => {
        this._rebuildLanguageMenu();
      }),
      this._settings.connect('changed::postprocess-enabled', () => {
        this._syncPostProcessSwitch();
      }),
      this._settings.connect('changed::postprocess-translate-enabled', () => {
        this._syncTranslateSwitch();
      }),
      this._settings.connect('changed::postprocess-translate-language', () => {
        this._rebuildTranslateLanguageMenu();
      }),
      this._settings.connect('changed::postprocess-prompts-json', () => {
        this._rebuildPromptPresetMenu();
      }),
      this._settings.connect('changed::postprocess-prompt-id', () => {
        this._rebuildPromptPresetMenu();
      }),
      this._settings.connect('changed::postprocess-provider-presets-json', () => {
        this._rebuildProviderPresetMenu();
      }),
      this._settings.connect('changed::postprocess-provider-preset-id', () => {
        this._rebuildProviderPresetMenu();
      }),
      this._settings.connect('changed::postprocess-provider', () => {
        this._rebuildProviderPresetMenu();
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

    const isInProgress = state === 'TRANSCRIBING' || state === 'POST_PROCESSING';

    if (state === 'RECORDING') {
      this.add_style_class_name('screen-recording-indicator');
      this._spinner.stop();
      this._idleBox.hide();
      this._recordingPill.show();
      this._startRecordingTimer();
      if (this.menu instanceof PopupMenu.PopupMenu && this.menu.isOpen) {
        this.menu.close(BoxPointer.PopupAnimation.NONE);
      }
    } else if (isInProgress) {
      this.remove_style_class_name('screen-recording-indicator');
      this._stopRecordingTimer();
      this._recordingPill.hide();
      this._idleBox.hide();
      this._spinner.play();
    } else {
      this.remove_style_class_name('screen-recording-indicator');
      this._stopRecordingTimer();
      this._recordingPill.hide();
      this._spinner.stop();
      this._idleBox.show();
    }

    switch (state) {
      case 'IDLE':
        this._icon.icon_name = 'audio-input-microphone-symbolic';
        this._recordItem.label.text = 'Start Recording';
        this._recordItem.setIcon('audio-input-microphone-symbolic');
        this._recordItem.setSensitive(true);
        break;
      case 'RECORDING':
        this._icon.icon_name = 'media-record-symbolic';
        this._recordItem.label.text = 'Stop Recording';
        this._recordItem.setIcon('media-playback-stop-symbolic');
        this._recordItem.setSensitive(true);
        break;
      case 'TRANSCRIBING':
        this._recordItem.label.text = this._onCancel ? 'Cancel Transcription' : 'Transcribing…';
        this._recordItem.setIcon('process-stop-symbolic');
        this._recordItem.setSensitive(Boolean(this._onCancel));
        break;
      case 'POST_PROCESSING':
        this._recordItem.label.text = this._onCancel
          ? 'Cancel Post-Processing'
          : 'Post-Processing…';
        this._recordItem.setIcon('process-stop-symbolic');
        this._recordItem.setSensitive(Boolean(this._onCancel));
        break;
      case 'OUTPUTTING':
        this._icon.icon_name = 'object-select-symbolic';
        this._recordItem.label.text = 'Outputting…';
        this._recordItem.setIcon('object-select-symbolic');
        this._recordItem.setSensitive(false);
        break;
      case 'ERROR':
        this._icon.icon_name = 'dialog-warning-symbolic';
        this._recordItem.label.text = 'Start Recording';
        this._recordItem.setIcon('audio-input-microphone-symbolic');
        this._recordItem.setSensitive(true);
        break;
    }

    this._syncShortcutHint();
    this._syncPostProcessIndicator();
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

    this._stopRecordingTimer();
    this._spinner.stop();

    if (this._capturedEventId !== null) {
      this.disconnect(this._capturedEventId);
      this._capturedEventId = null;
    }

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
    if (this._translateToggleId !== null) {
      this._translateSwitch.disconnect(this._translateToggleId);
      this._translateToggleId = null;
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
    this._syncShortcutHint();
    this._rebuildLanguageMenu();
    this._syncPostProcessSwitch();
    this._syncTranslateSwitch();
    this._rebuildTranslateLanguageMenu();
    this._rebuildPromptPresetMenu();
    this._rebuildProviderPresetMenu();
    this._rebuildHistorySection();
  }

  private _syncShortcutHint(): void {
    if (this._destroyed) {
      return;
    }
    const showHint = this._state === 'IDLE' || this._state === 'ERROR';
    const bindings = this._settings.get_strv('record-hotkey');
    const formatted = showHint ? formatShortcutHint(bindings[0] ?? '') : '';
    this._shortcutHintLabel.text = formatted;
    this._shortcutHintLabel.visible = formatted.length > 0;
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
    this._syncPostProcessIndicator();
  }

  private _syncTranslateSwitch(): void {
    if (this._destroyed) {
      return;
    }
    const enabled = this._settings.get_boolean('postprocess-translate-enabled');
    this._syncingTranslate = true;
    try {
      this._translateSwitch.setToggleState(enabled);
    } finally {
      this._syncingTranslate = false;
    }
    this._syncPostProcessIndicator();
  }

  private _syncPostProcessIndicator(): void {
    if (this._destroyed) {
      return;
    }
    const isIdle = this._state === 'IDLE';
    const refineEnabled = isIdle && this._settings.get_boolean('postprocess-enabled');
    const translateEnabled = isIdle && this._settings.get_boolean('postprocess-translate-enabled');

    this._refineBadge.visible = refineEnabled;
    this._translateBadge.visible = translateEnabled;
    this._badgeSeparator.visible = refineEnabled || translateEnabled;
  }

  private _rebuildTranslateLanguageMenu(): void {
    if (this._destroyed) {
      return;
    }

    const activeLang = resolveTranslationLanguage(
      this._settings.get_string('postprocess-translate-language'),
    );
    this._translateLangSubMenu.label.text = `Translate To: ${activeLang}`;
    this._translateLangSubMenu.menu.removeAll();

    const languages = QUICK_TRANSLATION_LANGUAGES.includes(activeLang)
      ? QUICK_TRANSLATION_LANGUAGES
      : [activeLang, ...QUICK_TRANSLATION_LANGUAGES];

    for (const lang of languages) {
      const item = new PopupMenu.PopupMenuItem(lang);
      item.setOrnament(lang === activeLang ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
      item.connect('activate', () => {
        this._settings.set_string('postprocess-translate-language', lang);
      });
      this._translateLangSubMenu.menu.addMenuItem(item);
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

  private _rebuildPromptPresetMenu(): void {
    if (this._destroyed) {
      return;
    }

    const rawJson = this._settings.get_string('postprocess-prompts-json');
    const activeId = this._settings.get_string('postprocess-prompt-id');
    const presets = mergePromptPresets(rawJson);
    const active = presets.find((p) => p.id === activeId) ?? presets[0];

    this._promptPresetSubMenu.label.text = `Prompt Preset: ${active?.name ?? 'None'}`;
    this._promptPresetSubMenu.menu.removeAll();

    if (presets.length === 0) {
      const emptyItem = new PopupMenu.PopupMenuItem('No prompts configured', {
        reactive: false,
        can_focus: false,
        style_class: 'transcriber-menu-empty',
      });
      this._promptPresetSubMenu.menu.addMenuItem(emptyItem);
      return;
    }

    for (const preset of presets) {
      const item = new PopupMenu.PopupMenuItem(preset.name);
      item.setOrnament(preset.id === active?.id ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
      item.connect('activate', () => {
        this._settings.set_string('postprocess-prompt-id', preset.id);
      });
      this._promptPresetSubMenu.menu.addMenuItem(item);
    }
  }

  private _rebuildProviderPresetMenu(): void {
    if (this._destroyed) {
      return;
    }

    const rawJson = this._settings.get_string('postprocess-provider-presets-json');
    const activeId = this._settings.get_string('postprocess-provider-preset-id');
    const presets = ensureProviderPresets(rawJson);
    const active = presets.find((p) => p.id === activeId) ?? presets[0];

    this._providerPresetSubMenu.label.text = `Provider: ${active?.name ?? 'None'}`;
    this._providerPresetSubMenu.menu.removeAll();

    if (presets.length === 0) {
      const emptyItem = new PopupMenu.PopupMenuItem('No providers configured', {
        reactive: false,
        can_focus: false,
        style_class: 'transcriber-menu-empty',
      });
      this._providerPresetSubMenu.menu.addMenuItem(emptyItem);
      return;
    }

    for (const preset of presets) {
      const item = new PopupMenu.PopupMenuItem(preset.name);
      item.setOrnament(preset.id === active?.id ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
      item.connect('activate', () => {
        this._settings.set_string('postprocess-provider-preset-id', preset.id);
        this._settings.set_string('postprocess-provider', preset.provider);
        this._settings.set_string('postprocess-base-url', preset.baseUrl);
        this._settings.set_string('postprocess-model', preset.model);
        this._settings.set_string('postprocess-thinking-level', preset.thinkingLevel);
      });
      this._providerPresetSubMenu.menu.addMenuItem(item);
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
      const age = formatRelativeAge(entry.timestamp);
      if (age.length > 0) {
        const ageLabel = new St.Label({
          text: age,
          style_class: 'transcriber-menu-meta',
          x_expand: true,
          x_align: Clutter.ActorAlign.END,
          y_align: Clutter.ActorAlign.CENTER,
        });
        item.add_child(ageLabel);
      }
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

  private _startRecordingTimer(): void {
    this._stopRecordingTimer();
    this._recordingStartedUs = GLib.get_monotonic_time();
    this._recordingTimeLabel.text = formatRecordingElapsed(0);
    this._recordingTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
      if (this._destroyed || this._state !== 'RECORDING') {
        this._recordingTimerId = null;
        return GLib.SOURCE_REMOVE;
      }
      const elapsedSec = Math.floor(
        (GLib.get_monotonic_time() - this._recordingStartedUs) / 1_000_000,
      );
      this._recordingTimeLabel.text = formatRecordingElapsed(elapsedSec);
      return GLib.SOURCE_CONTINUE;
    });
  }

  private _stopRecordingTimer(): void {
    if (this._recordingTimerId !== null) {
      GLib.Source.remove(this._recordingTimerId);
      this._recordingTimerId = null;
    }
  }

  private _getLanguageMode(): LanguageMode {
    return this._settings.get_string('language-mode') === 'auto' ? 'auto' : 'pinned';
  }
}

export const PanelIndicator = GObject.registerClass(
  {
    GTypeName: 'TranscriberPanelIndicator',
  },
  PanelIndicatorImpl,
) as unknown as typeof PanelIndicatorImpl;

export type PanelIndicatorInstance = InstanceType<typeof PanelIndicator>;
