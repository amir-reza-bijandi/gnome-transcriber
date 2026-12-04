import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import type { ActivationMode, OutputMode, PillPosition } from '../core/types.js';

interface ChoiceOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

const ACTIVATION_MODES: readonly ChoiceOption<ActivationMode>[] = [
  { value: 'toggle', label: 'Toggle (press to start / stop)' },
  { value: 'hold', label: 'Push-to-Talk (hold to record)' },
];

const OUTPUT_MODES: readonly ChoiceOption<OutputMode>[] = [
  { value: 'direct-paste', label: 'Direct Paste (Recommended)' },
  { value: 'clipboard-only', label: 'Clipboard Only' },
  { value: 'direct-type', label: 'Direct Type (Latin/ASCII best-effort)' },
];

const PILL_POSITIONS: readonly ChoiceOption<PillPosition>[] = [
  { value: 'bottom', label: 'Bottom' },
  { value: 'top', label: 'Top' },
  { value: 'hidden', label: 'Hidden' },
];

type PanelBox = 'left' | 'center' | 'right';

const PANEL_BOXES: readonly ChoiceOption<PanelBox>[] = [
  { value: 'left', label: 'Left' },
  { value: 'center', label: 'Center' },
  { value: 'right', label: 'Right' },
];

interface MicSource {
  id: string;
  label: string;
}

function createChoiceComboRow<T extends string>(
  settings: Gio.Settings,
  key: string,
  title: string,
  subtitle: string | undefined,
  options: readonly ChoiceOption<T>[],
  registerCleanup: (fn: () => void) => void,
): Adw.ComboRow {
  const model = Gtk.StringList.new(options.map((opt) => opt.label));
  const row = new Adw.ComboRow({
    title,
    model,
  });
  if (subtitle) {
    row.set_subtitle(subtitle);
  }

  let syncing = false;
  const syncFromSettings = (): void => {
    syncing = true;
    try {
      const current = settings.get_string(key);
      const idx = options.findIndex((opt) => opt.value === current);
      row.set_selected(idx >= 0 ? idx : 0);
    } finally {
      syncing = false;
    }
  };

  syncFromSettings();

  row.connect('notify::selected', () => {
    if (syncing) {
      return;
    }
    const selected = options[row.get_selected()];
    if (selected && settings.get_string(key) !== selected.value) {
      settings.set_string(key, selected.value);
    }
  });

  const changedId = settings.connect(`changed::${key}`, syncFromSettings);
  registerCleanup(() => {
    settings.disconnect(changedId);
  });

  return row;
}

function createShortcutRow(
  settings: Gio.Settings,
  key: string,
  title: string,
  subtitle: string,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({
    title,
    subtitle,
    activatable: true,
  });

  const shortcutLabel = new Gtk.ShortcutLabel({
    disabled_text: 'Disabled',
    valign: Gtk.Align.CENTER,
  });

  const setButton = new Gtk.Button({
    label: 'Set…',
    valign: Gtk.Align.CENTER,
  });

  const clearButton = new Gtk.Button({
    icon_name: 'edit-clear-symbolic',
    tooltip_text: 'Clear shortcut',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });

  const updateFromSettings = (): void => {
    const bindings = settings.get_strv(key);
    const accel = bindings[0] ?? '';
    shortcutLabel.set_accelerator(accel);
    clearButton.set_sensitive(accel.length > 0);
  };

  updateFromSettings();

  const changedId = settings.connect(`changed::${key}`, updateFromSettings);
  registerCleanup(() => {
    settings.disconnect(changedId);
  });

  const openCaptureDialog = (): void => {
    const root = row.get_root();
    const dialog = new Gtk.Window({
      title: `Set ${title}`,
      modal: true,
      resizable: false,
      default_width: 360,
      default_height: 150,
    });
    if (root instanceof Gtk.Window) {
      dialog.set_transient_for(root);
    }

    const box = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL,
      spacing: 12,
      margin_top: 24,
      margin_bottom: 24,
      margin_start: 24,
      margin_end: 24,
      valign: Gtk.Align.CENTER,
      halign: Gtk.Align.CENTER,
    });

    const heading = new Gtk.Label({
      label: `Press a key combination for "${title}"`,
      wrap: true,
      justify: Gtk.Justification.CENTER,
      css_classes: ['title-4'],
    });
    const hint = new Gtk.Label({
      label: 'Press Escape to cancel or BackSpace to clear.',
      wrap: true,
      justify: Gtk.Justification.CENTER,
      css_classes: ['dim-label'],
    });
    box.append(heading);
    box.append(hint);
    dialog.set_child(box);

    const keyController = new Gtk.EventControllerKey();
    keyController.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
      const mods = state & Gtk.accelerator_get_default_mod_mask();

      if (keyval === Gdk.KEY_Escape && mods === 0) {
        if (key === 'cancel-hotkey') {
          settings.set_strv(key, ['Escape']);
        }
        dialog.close();
        return Gdk.EVENT_STOP;
      }

      if (keyval === Gdk.KEY_BackSpace && mods === 0) {
        settings.set_strv(key, []);
        dialog.close();
        return Gdk.EVENT_STOP;
      }

      if (!Gtk.accelerator_valid(keyval, mods)) {
        return Gdk.EVENT_PROPAGATE;
      }

      const accel = Gtk.accelerator_name(keyval, mods);
      if (accel && accel.length > 0) {
        settings.set_strv(key, [accel]);
        dialog.close();
        return Gdk.EVENT_STOP;
      }

      return Gdk.EVENT_PROPAGATE;
    });

    dialog.add_controller(keyController);
    dialog.present();
  };

  setButton.connect('clicked', openCaptureDialog);
  row.connect('activated', openCaptureDialog);
  clearButton.connect('clicked', () => {
    settings.set_strv(key, []);
  });

  row.add_suffix(shortcutLabel);
  row.add_suffix(setButton);
  row.add_suffix(clearButton);

  return row;
}

function parsePactlSources(stdout: string): MicSource[] {
  const sources: MicSource[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const cols = line.split('\t');
    const name = cols[1]?.trim();
    if (!name || name.endsWith('.monitor')) {
      continue;
    }
    sources.push({ id: name, label: name });
  }
  return sources;
}

function listPactlSourcesAsync(cancellable: Gio.Cancellable): Promise<MicSource[]> {
  return new Promise((resolve) => {
    let proc: Gio.Subprocess;
    try {
      proc = Gio.Subprocess.new(
        ['pactl', 'list', 'short', 'sources'],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
      );
    } catch {
      resolve([]);
      return;
    }

    proc.communicate_utf8_async(null, cancellable, (_src, res) => {
      try {
        const [ok, stdout] = proc.communicate_utf8_finish(res);
        if (!ok || !stdout) {
          resolve([]);
          return;
        }
        resolve(parsePactlSources(stdout));
      } catch {
        resolve([]);
      }
    });
  });
}

export function buildGeneralPage(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: 'General',
    icon_name: 'preferences-system-symbolic',
  });

  // --- Hotkeys & Activation ---
  const shortcutsGroup = new Adw.PreferencesGroup({
    title: 'Shortcuts & Activation',
    description: 'Configure global hotkeys and recording behavior.',
  });

  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'record-hotkey',
      'Record Hotkey',
      'Start or stop dictation',
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'invert-postprocess-hotkey',
      'Invert Post-Processing Hotkey',
      'Optional one-off shortcut that flips LLM post-processing for that recording',
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'cancel-hotkey',
      'Cancel Hotkey',
      'Cancel an active recording or transcription',
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'cycle-preset-hotkey',
      'Switch Prompt Preset',
      'Cycle through post-processing prompt presets and show an OSD',
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createChoiceComboRow(
      settings,
      'activation-mode',
      'Activation Mode',
      'Toggle mode or Push-to-Talk while holding the record shortcut',
      ACTIVATION_MODES,
      registerCleanup,
    ),
  );

  page.add(shortcutsGroup);

  // --- Audio & Microphone ---
  const audioGroup = new Adw.PreferencesGroup({
    title: 'Audio Input',
    description: 'Select the PipeWire/PulseAudio microphone source and recording safety limit.',
  });

  let micSources: MicSource[] = [{ id: '', label: 'Default (System)' }];
  const savedMic = settings.get_string('mic-device');
  if (savedMic.length > 0) {
    micSources.push({ id: savedMic, label: savedMic });
  }

  const micRow = new Adw.ComboRow({
    title: 'Microphone',
    subtitle: 'System default or a specific input source',
    model: Gtk.StringList.new(micSources.map((s) => s.label)),
  });

  let syncingMic = false;
  const syncMicSelection = (): void => {
    syncingMic = true;
    try {
      const current = settings.get_string('mic-device');
      const idx = micSources.findIndex((s) => s.id === current);
      micRow.set_selected(idx >= 0 ? idx : 0);
    } finally {
      syncingMic = false;
    }
  };
  syncMicSelection();

  micRow.connect('notify::selected', () => {
    if (syncingMic) {
      return;
    }
    const chosen = micSources[micRow.get_selected()];
    if (chosen && settings.get_string('mic-device') !== chosen.id) {
      settings.set_string('mic-device', chosen.id);
    }
  });

  const micChangedId = settings.connect('changed::mic-device', syncMicSelection);
  registerCleanup(() => {
    settings.disconnect(micChangedId);
  });

  let micCancellable: Gio.Cancellable | null = null;
  let disposed = false;
  registerCleanup(() => {
    disposed = true;
    micCancellable?.cancel();
    micCancellable = null;
  });

  const refreshMics = (): void => {
    micCancellable?.cancel();
    const cancellable = new Gio.Cancellable();
    micCancellable = cancellable;

    void listPactlSourcesAsync(cancellable).then((detected) => {
      if (disposed || cancellable.is_cancelled()) {
        return;
      }
      const next: MicSource[] = [{ id: '', label: 'Default (System)' }, ...detected];
      const current = settings.get_string('mic-device');
      if (current.length > 0 && !next.some((s) => s.id === current)) {
        next.push({ id: current, label: `${current} (Unavailable)` });
      }
      micSources = next;
      syncingMic = true;
      try {
        micRow.set_model(Gtk.StringList.new(micSources.map((s) => s.label)));
        const idx = micSources.findIndex((s) => s.id === current);
        micRow.set_selected(idx >= 0 ? idx : 0);
      } finally {
        syncingMic = false;
      }
    });
  };

  const refreshMicButton = new Gtk.Button({
    icon_name: 'view-refresh-symbolic',
    tooltip_text: 'Refresh microphones',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  refreshMicButton.connect('clicked', refreshMics);
  audioGroup.set_header_suffix(refreshMicButton);
  audioGroup.add(micRow);

  const maxDurationRow = new Adw.SpinRow({
    title: 'Maximum Recording Duration (s)',
    subtitle: 'Safety cap after which recording stops automatically',
    adjustment: new Gtk.Adjustment({
      lower: 10,
      upper: 600,
      step_increment: 10,
      page_increment: 30,
      value: settings.get_int('max-recording-seconds'),
    }),
  });
  settings.bind('max-recording-seconds', maxDurationRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  audioGroup.add(maxDurationRow);

  page.add(audioGroup);
  refreshMics();

  // --- Output & Paste ---
  const outputGroup = new Adw.PreferencesGroup({
    title: 'Output & Paste',
    description:
      'Direct Paste is recommended on Wayland, especially for Persian and non-Latin Unicode text.',
  });

  outputGroup.add(
    createChoiceComboRow(
      settings,
      'output-mode',
      'Output Mode',
      'How completed transcriptions are delivered to the focused window',
      OUTPUT_MODES,
      registerCleanup,
    ),
  );

  const preserveClipboardRow = new Adw.SwitchRow({
    title: 'Keep Text in Clipboard',
    subtitle: 'Keep transcribed text in the clipboard after direct paste or direct type',
  });
  settings.bind(
    'preserve-clipboard',
    preserveClipboardRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  outputGroup.add(preserveClipboardRow);

  const pasteDelayRow = new Adw.SpinRow({
    title: 'Paste Delay (ms)',
    subtitle: 'Delay before synthesizing Ctrl+V / Ctrl+Shift+V after copying',
    adjustment: new Gtk.Adjustment({
      lower: 0,
      upper: 2000,
      step_increment: 10,
      page_increment: 50,
      value: settings.get_int('paste-delay-ms'),
    }),
  });
  settings.bind('paste-delay-ms', pasteDelayRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  outputGroup.add(pasteDelayRow);

  const terminalClassesRow = new Adw.EntryRow({
    title: 'Terminal WM_CLASS List (comma-separated)',
    show_apply_button: true,
    tooltip_text: 'Window classes that receive Ctrl+Shift+V instead of Ctrl+V during Direct Paste',
  });

  let syncingTerminals = false;
  const syncTerminalsFromSettings = (): void => {
    syncingTerminals = true;
    try {
      terminalClassesRow.set_text(settings.get_strv('terminal-classes').join(', '));
    } finally {
      syncingTerminals = false;
    }
  };
  syncTerminalsFromSettings();

  const saveTerminals = (): void => {
    if (syncingTerminals) {
      return;
    }
    const parsed = terminalClassesRow
      .get_text()
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    settings.set_strv('terminal-classes', parsed);
  };

  terminalClassesRow.connect('apply', saveTerminals);
  const terminalsChangedId = settings.connect(
    'changed::terminal-classes',
    syncTerminalsFromSettings,
  );
  registerCleanup(() => {
    settings.disconnect(terminalsChangedId);
  });
  outputGroup.add(terminalClassesRow);

  page.add(outputGroup);

  // --- Overlay & Panel ---
  const uiGroup = new Adw.PreferencesGroup({
    title: 'Overlay & Panel',
  });

  uiGroup.add(
    createChoiceComboRow(
      settings,
      'pill-position',
      'Floating Pill Position',
      'Screen anchor for the dictation status pill',
      PILL_POSITIONS,
      registerCleanup,
    ),
  );

  const livePreviewRow = new Adw.SwitchRow({
    title: 'Live Pill Text Preview',
    subtitle: 'Show partial transcription text below the floating pill while recording',
  });
  settings.bind('live-preview-enabled', livePreviewRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  uiGroup.add(livePreviewRow);

  const previewMaxLinesRow = new Adw.SpinRow({
    title: 'Live Preview Max Lines',
    subtitle: 'Maximum wrapped lines shown in the preview box',
    adjustment: new Gtk.Adjustment({
      lower: 1,
      upper: 6,
      step_increment: 1,
      page_increment: 1,
      value: settings.get_int('live-preview-max-lines'),
    }),
  });
  settings.bind(
    'live-preview-max-lines',
    previewMaxLinesRow,
    'value',
    Gio.SettingsBindFlags.DEFAULT,
  );
  uiGroup.add(previewMaxLinesRow);

  const panelIndicatorRow = new Adw.SwitchRow({
    title: 'Top Panel Indicator',
    subtitle: 'Show the Transcriber status icon and quick menu in the GNOME Shell top bar',
  });
  settings.bind(
    'panel-indicator-enabled',
    panelIndicatorRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  uiGroup.add(panelIndicatorRow);

  uiGroup.add(
    createChoiceComboRow(
      settings,
      'panel-indicator-box',
      'Top Panel Section',
      'Which section of the top bar holds the Transcriber icon',
      PANEL_BOXES,
      registerCleanup,
    ),
  );

  const panelOffsetRow = new Adw.SpinRow({
    title: 'Top Panel Position Offset',
    subtitle: 'Order index within the selected top bar section (0 = leftmost)',
    adjustment: new Gtk.Adjustment({
      lower: 0,
      upper: 30,
      step_increment: 1,
      page_increment: 5,
      value: settings.get_int('panel-indicator-offset'),
    }),
  });
  settings.bind('panel-indicator-offset', panelOffsetRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  uiGroup.add(panelOffsetRow);

  page.add(uiGroup);

  return page;
}
