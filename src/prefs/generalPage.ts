import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import type {
  ActivationMode,
  OutputMode,
  PillPosition,
  PillVisualizerStyle,
} from '../core/types.js';
import { getHelperPath, helperInstallCommand, helperVersion } from '../core/helperPath.js';
import { clampDuckVolumePercent } from '../core/audioDucking.js';
import { SETTINGS_GROUPS } from '../core/settingsKeys.js';
import type { RevealStyle } from '../core/textReveal.js';
import {
  CUSTOM_SOUND_OPTION_ID,
  SOUND_CUE_PRESETS,
  getSoundCueDisplayLabel,
  isCustomSoundPath,
  resolveSoundCue,
} from '../core/soundCues.js';
import { createGroupResetButton, createResetAllGroup } from './resetHelpers.js';
import { SoundPreviewPlayer } from './soundPreview.js';
import {
  MAX_VISUALIZER_SENSITIVITY,
  MIN_VISUALIZER_SENSITIVITY,
  PILL_VISUALIZER_STYLES,
  VISUALIZER_HEIGHT,
  VISUALIZER_WIDTH,
  VisualizerEngine,
  clampVisualizerSensitivity,
  drawVisualizer,
  generateDemoLevels,
  normalizePillVisualizerStyle,
  type CairoContextLike,
  type RgbaColor,
} from '../ui/visualizerEngine.js';

interface ChoiceOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

const ACTIVATION_MODES: readonly ChoiceOption<ActivationMode>[] = [
  { value: 'toggle', label: 'Toggle' },
  { value: 'hold', label: 'Push-to-Talk' },
];

const OUTPUT_MODES: readonly ChoiceOption<OutputMode>[] = [
  { value: 'direct-paste', label: 'Direct Paste (Recommended)' },
  { value: 'clipboard-only', label: 'Clipboard Only' },
  { value: 'direct-type', label: 'Direct Type' },
];

const PILL_POSITIONS: readonly ChoiceOption<PillPosition>[] = [
  { value: 'bottom', label: 'Bottom' },
  { value: 'top', label: 'Top' },
  { value: 'hidden', label: 'Hidden' },
];

const PREVIEW_ANIMATIONS: readonly ChoiceOption<RevealStyle>[] = [
  { value: 'rise', label: 'Rise' },
  { value: 'none', label: 'None' },
  { value: 'fade', label: 'Fade' },
  { value: 'wipe', label: 'Wipe' },
  { value: 'highlight', label: 'Highlight' },
  { value: 'typewriter', label: 'Typewriter' },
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
  subtitle: string | undefined,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({
    title,
    activatable: true,
  });
  if (subtitle) {
    row.set_subtitle(subtitle);
  }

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
    const allowsEscapeBinding = key === 'cancel-hotkey';
    const dialog = new Adw.Dialog({
      title: `Set ${title}`,
      content_width: 420,
      content_height: 300,
    });

    const toolbarView = new Adw.ToolbarView();
    toolbarView.add_top_bar(
      new Adw.HeaderBar({
        show_end_title_buttons: true,
      }),
    );

    const statusPage = new Adw.StatusPage({
      icon_name: 'input-keyboard-symbolic',
      title: `Press a key combination for "${title}"`,
      description: allowsEscapeBinding
        ? 'Press Esc or another key to bind, BackSpace to clear, or close this dialog to cancel.'
        : 'Press Escape to cancel or BackSpace to clear.',
      css_classes: ['compact'],
    });
    toolbarView.set_content(statusPage);
    dialog.set_child(toolbarView);

    const keyController = new Gtk.EventControllerKey({
      propagation_phase: Gtk.PropagationPhase.CAPTURE,
    });
    keyController.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
      const mods = state & Gtk.accelerator_get_default_mod_mask();

      if (keyval === Gdk.KEY_Escape && mods === 0) {
        if (allowsEscapeBinding) {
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
    dialog.present(row);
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

interface PactlSourceJson {
  name?: unknown;
  description?: unknown;
  monitor_source?: unknown;
  properties?: Record<string, unknown>;
}

function parsePactlSourcesJson(stdout: string): MicSource[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) {
      return null;
    }

    const rawSources: MicSource[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const src = item as PactlSourceJson;
      const name = typeof src.name === 'string' ? src.name.trim() : '';
      if (name.length === 0 || name.endsWith('.monitor')) {
        continue;
      }
      if (typeof src.monitor_source === 'string' && src.monitor_source.trim().length > 0) {
        continue;
      }
      const props = src.properties;
      if (props && props['device.class'] === 'monitor') {
        continue;
      }

      const description = typeof src.description === 'string' ? src.description.trim() : '';
      const deviceDesc =
        props && typeof props['device.description'] === 'string'
          ? props['device.description'].trim()
          : '';
      const nodeNick =
        props && typeof props['node.nick'] === 'string' ? props['node.nick'].trim() : '';
      const label = description || deviceDesc || nodeNick || name;
      rawSources.push({ id: name, label });
    }

    const labelCounts = new Map<string, number>();
    for (const src of rawSources) {
      labelCounts.set(src.label, (labelCounts.get(src.label) ?? 0) + 1);
    }

    return rawSources.map((src) =>
      (labelCounts.get(src.label) ?? 0) > 1
        ? { id: src.id, label: `${src.label} (${src.id})` }
        : src,
    );
  } catch {
    return null;
  }
}

function parsePactlSourcesShort(stdout: string): MicSource[] {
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

function runCommandStdoutAsync(
  argv: string[],
  cancellable: Gio.Cancellable,
): Promise<string | null> {
  return new Promise((resolve) => {
    let proc: Gio.Subprocess;
    try {
      proc = Gio.Subprocess.new(
        argv,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
      );
    } catch {
      resolve(null);
      return;
    }

    proc.communicate_utf8_async(null, cancellable, (_src, res) => {
      try {
        const [ok, stdout] = proc.communicate_utf8_finish(res);
        if (!ok || !stdout || !proc.get_successful()) {
          resolve(null);
          return;
        }
        resolve(stdout);
      } catch {
        resolve(null);
      }
    });
  });
}

async function listPactlSourcesAsync(cancellable: Gio.Cancellable): Promise<MicSource[]> {
  const jsonStdout = await runCommandStdoutAsync(
    ['pactl', '-f', 'json', 'list', 'sources'],
    cancellable,
  );
  if (jsonStdout !== null) {
    const parsed = parsePactlSourcesJson(jsonStdout);
    if (parsed !== null) {
      return parsed;
    }
  }

  if (cancellable.is_cancelled()) {
    return [];
  }

  const shortStdout = await runCommandStdoutAsync(
    ['pactl', 'list', 'short', 'sources'],
    cancellable,
  );
  return shortStdout !== null ? parsePactlSourcesShort(shortStdout) : [];
}

const DEFAULT_PREVIEW_ACCENT: RgbaColor = {
  r: 53 / 255,
  g: 132 / 255,
  b: 228 / 255,
  a: 1,
};

function readAdwaitaAccentColor(): RgbaColor {
  try {
    const styleManager = Adw.StyleManager.get_default() as Adw.StyleManager & {
      get_accent_color_rgba?: () => Gdk.RGBA;
    };
    const rgba = styleManager.get_accent_color_rgba?.();
    if (rgba && rgba.alpha > 0) {
      return {
        r: rgba.red,
        g: rgba.green,
        b: rgba.blue,
        a: rgba.alpha,
      };
    }
  } catch {
    // Fallback to Adwaita blue when running under older Libadwaita builds.
  }
  return DEFAULT_PREVIEW_ACCENT;
}

function drawPreviewPillBackdrop(cr: CairoContextLike, width: number, height: number): void {
  const inset = 0.5;
  const w = width - inset * 2;
  const h = height - inset * 2;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return;
  }
  const r = Math.min(h / 2, w / 2);

  cr.newPath();
  cr.arc(inset + w - r, inset + r, r, -Math.PI / 2, Math.PI / 2);
  cr.arc(inset + r, inset + r, r, Math.PI / 2, (3 * Math.PI) / 2);
  cr.closePath();

  cr.setSourceRGBA(0.11, 0.11, 0.13, 0.94);
  cr.fill();

  cr.newPath();
  cr.arc(inset + w - r, inset + r, r, -Math.PI / 2, Math.PI / 2);
  cr.arc(inset + r, inset + r, r, Math.PI / 2, (3 * Math.PI) / 2);
  cr.closePath();

  cr.setLineWidth(1);
  cr.setSourceRGBA(1, 1, 1, 0.12);
  cr.stroke();
}

function createPreviewFontRow(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({ title: 'Live Preview Font' });
  const systemSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
  const fontButton = new Gtk.FontDialogButton({
    dialog: new Gtk.FontDialog({ title: 'Live Preview Font' }),
    valign: Gtk.Align.CENTER,
  });
  const systemButton = new Gtk.Button({
    icon_name: 'edit-undo-symbolic',
    tooltip_text: 'Use system font',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  row.add_suffix(systemButton);
  row.add_suffix(fontButton);

  // Showing the system font in the button must not be saved as a user choice.
  let syncing = false;
  const sync = (): void => {
    const font = settings.get_string('live-preview-font');
    syncing = true;
    fontButton.set_font_desc(
      Pango.FontDescription.from_string(font || systemSettings.get_string('font-name')),
    );
    syncing = false;
    row.subtitle = font ? 'Custom font' : 'Following the system font';
    systemButton.visible = font.length > 0;
  };

  fontButton.connect('notify::font-desc', () => {
    const description = fontButton.get_font_desc();
    if (!syncing && description) {
      settings.set_string('live-preview-font', description.to_string());
    }
  });
  systemButton.connect('clicked', () => settings.reset('live-preview-font'));

  const changedId = settings.connect('changed::live-preview-font', sync);
  const systemChangedId = systemSettings.connect('changed::font-name', sync);
  registerCleanup(() => {
    settings.disconnect(changedId);
    systemSettings.disconnect(systemChangedId);
  });
  sync();

  return row;
}

function createVisualizerSensitivityRow(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({
    title: 'Animation Sensitivity',
    subtitle: 'Adjust how strongly your voice drives the animation',
  });

  const adjustment = new Gtk.Adjustment({
    lower: MIN_VISUALIZER_SENSITIVITY,
    upper: MAX_VISUALIZER_SENSITIVITY,
    step_increment: 5,
    page_increment: 25,
    value: clampVisualizerSensitivity(settings.get_int('pill-visualizer-sensitivity')),
  });

  const scale = new Gtk.Scale({
    orientation: Gtk.Orientation.HORIZONTAL,
    adjustment,
    digits: 0,
    draw_value: false,
    hexpand: false,
    width_request: 160,
    valign: Gtk.Align.CENTER,
  });
  scale.add_mark(100, Gtk.PositionType.BOTTOM, null);

  const valueLabel = new Gtk.Label({
    label: `${Math.round(adjustment.get_value())}%`,
    width_chars: 4,
    xalign: 1,
    valign: Gtk.Align.CENTER,
    css_classes: ['dim-label', 'numeric'],
  });

  let syncing = false;
  const syncFromSettings = (): void => {
    syncing = true;
    try {
      const value = clampVisualizerSensitivity(settings.get_int('pill-visualizer-sensitivity'));
      if (Math.round(adjustment.get_value()) !== value) {
        adjustment.set_value(value);
      }
      valueLabel.set_label(`${value}%`);
    } finally {
      syncing = false;
    }
  };

  const valueChangedId = adjustment.connect('value-changed', () => {
    const rounded = clampVisualizerSensitivity(adjustment.get_value());
    valueLabel.set_label(`${rounded}%`);
    if (syncing) {
      return;
    }
    if (settings.get_int('pill-visualizer-sensitivity') !== rounded) {
      settings.set_int('pill-visualizer-sensitivity', rounded);
    }
  });

  const changedId = settings.connect('changed::pill-visualizer-sensitivity', syncFromSettings);
  registerCleanup(() => {
    settings.disconnect(changedId);
    adjustment.disconnect(valueChangedId);
  });

  row.add_suffix(scale);
  row.add_suffix(valueLabel);
  return row;
}

function createVisualizerPreviewRow(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({
    title: 'Animation Preview',
    subtitle: 'Simulated voice activity for the selected style',
  });

  const previewWidth = VISUALIZER_WIDTH + 28;
  const previewHeight = VISUALIZER_HEIGHT + 12;
  const previewArea = new Gtk.DrawingArea({
    content_width: previewWidth,
    content_height: previewHeight,
    valign: Gtk.Align.CENTER,
  });

  const engine = new VisualizerEngine();
  engine.setSensitivity(settings.get_int('pill-visualizer-sensitivity'));
  let currentStyle: PillVisualizerStyle = normalizePillVisualizerStyle(
    settings.get_string('pill-visualizer-style'),
  );
  let timerId: number | null = null;
  let lastTickUs: number | null = null;
  let elapsedSec = 0;
  let disposed = false;

  const stopPreviewLoop = (): void => {
    if (timerId !== null) {
      GLib.Source.remove(timerId);
      timerId = null;
    }
    lastTickUs = null;
  };

  const startPreviewLoop = (): void => {
    if (disposed || timerId !== null) {
      return;
    }
    lastTickUs = GLib.get_monotonic_time();
    timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
      if (disposed || !previewArea.get_mapped()) {
        timerId = null;
        lastTickUs = null;
        return GLib.SOURCE_REMOVE;
      }
      const nowUs = GLib.get_monotonic_time();
      const prevUs = lastTickUs ?? nowUs;
      lastTickUs = nowUs;
      const dtSec = Math.max(0.001, (nowUs - prevUs) / 1_000_000);
      elapsedSec += dtSec;
      engine.setTargetLevels(generateDemoLevels(elapsedSec));
      engine.step(dtSec);
      previewArea.queue_draw();
      return GLib.SOURCE_CONTINUE;
    });
  };

  previewArea.set_draw_func((_area, cr, width, height) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const cairo = cr as unknown as CairoContextLike & {
      translate: (tx: number, ty: number) => void;
    };
    drawPreviewPillBackdrop(cairo, width, height);

    const offsetX = Math.round((width - VISUALIZER_WIDTH) / 2);
    const offsetY = Math.round((height - VISUALIZER_HEIGHT) / 2);
    cairo.save();
    try {
      cairo.translate(offsetX, offsetY);
      drawVisualizer(
        cairo,
        VISUALIZER_WIDTH,
        VISUALIZER_HEIGHT,
        currentStyle,
        engine.getSnapshot(),
        readAdwaitaAccentColor(),
      );
    } finally {
      cairo.restore();
    }
  });

  const mapId = previewArea.connect('map', startPreviewLoop);
  const unmapId = previewArea.connect('unmap', stopPreviewLoop);
  const styleChangedId = settings.connect('changed::pill-visualizer-style', () => {
    currentStyle = normalizePillVisualizerStyle(settings.get_string('pill-visualizer-style'));
    previewArea.queue_draw();
  });
  const sensitivityChangedId = settings.connect('changed::pill-visualizer-sensitivity', () => {
    engine.setSensitivity(settings.get_int('pill-visualizer-sensitivity'));
    previewArea.queue_draw();
  });

  registerCleanup(() => {
    disposed = true;
    stopPreviewLoop();
    settings.disconnect(styleChangedId);
    settings.disconnect(sensitivityChangedId);
    previewArea.disconnect(mapId);
    previewArea.disconnect(unmapId);
  });

  row.add_suffix(previewArea);
  return row;
}

function createDuckingVolumeRow(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.ActionRow {
  const row = new Adw.ActionRow({
    title: 'Recording Volume Level',
    subtitle: 'Maximum system output volume while recording',
  });

  const adjustment = new Gtk.Adjustment({
    lower: 0,
    upper: 100,
    step_increment: 5,
    page_increment: 10,
    value: clampDuckVolumePercent(settings.get_int('audio-ducking-volume')),
  });

  const scale = new Gtk.Scale({
    orientation: Gtk.Orientation.HORIZONTAL,
    adjustment,
    digits: 0,
    draw_value: false,
    hexpand: false,
    width_request: 160,
    valign: Gtk.Align.CENTER,
  });
  scale.add_mark(0, Gtk.PositionType.BOTTOM, null);
  scale.add_mark(50, Gtk.PositionType.BOTTOM, null);
  scale.add_mark(100, Gtk.PositionType.BOTTOM, null);

  const valueLabel = new Gtk.Label({
    label: `${Math.round(adjustment.get_value())}%`,
    width_chars: 4,
    xalign: 1,
    valign: Gtk.Align.CENTER,
    css_classes: ['dim-label', 'numeric'],
  });

  let syncing = false;
  const syncFromSettings = (): void => {
    syncing = true;
    try {
      const value = clampDuckVolumePercent(settings.get_int('audio-ducking-volume'));
      if (Math.round(adjustment.get_value()) !== value) {
        adjustment.set_value(value);
      }
      valueLabel.set_label(`${value}%`);
    } finally {
      syncing = false;
    }
  };

  const valueChangedId = adjustment.connect('value-changed', () => {
    const rounded = clampDuckVolumePercent(adjustment.get_value());
    valueLabel.set_label(`${rounded}%`);
    if (syncing) {
      return;
    }
    if (settings.get_int('audio-ducking-volume') !== rounded) {
      settings.set_int('audio-ducking-volume', rounded);
    }
  });

  const changedId = settings.connect('changed::audio-ducking-volume', syncFromSettings);
  registerCleanup(() => {
    settings.disconnect(changedId);
    adjustment.disconnect(valueChangedId);
  });

  row.add_suffix(scale);
  row.add_suffix(valueLabel);
  return row;
}

function createAudioFileFilter(): Gtk.FileFilter {
  const filter = new Gtk.FileFilter();
  filter.set_name('Ogg & WAV audio (*.ogg, *.oga, *.wav)');
  filter.add_mime_type('audio/ogg');
  filter.add_mime_type('audio/x-vorbis+ogg');
  filter.add_mime_type('audio/wav');
  filter.add_mime_type('audio/x-wav');
  filter.add_pattern('*.ogg');
  filter.add_pattern('*.oga');
  filter.add_pattern('*.wav');
  return filter;
}

function createSoundCueRow(
  settings: Gio.Settings,
  key: string,
  title: string,
  soundPreview: SoundPreviewPlayer,
  registerCleanup: (fn: () => void) => void,
): Adw.ComboRow {
  const options: Array<{ id: string; label: string }> = [
    ...SOUND_CUE_PRESETS.map((preset) => ({ id: preset.id, label: preset.label })),
    { id: CUSTOM_SOUND_OPTION_ID, label: 'Custom file…' },
  ];
  const customOptionIndex = options.length - 1;

  const row = new Adw.ComboRow({
    title,
    model: Gtk.StringList.new(options.map((opt) => opt.label)),
    use_markup: false,
  });

  const chooseFileBtn = new Gtk.Button({
    icon_name: 'document-open-symbolic',
    tooltip_text: 'Choose audio file',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
    visible: false,
  });

  const previewBtn = new Gtk.Button({
    icon_name: 'media-playback-start-symbolic',
    tooltip_text: 'Preview sound',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });

  let syncing = false;
  let disposed = false;

  const syncFromSettings = (): void => {
    syncing = true;
    try {
      const value = settings.get_string(key).trim();
      const isCustom = isCustomSoundPath(value);
      const presetIdx = isCustom ? -1 : options.findIndex((opt) => opt.id === value);

      if (isCustom) {
        row.set_selected(customOptionIndex);
        row.set_subtitle(getSoundCueDisplayLabel(value));
        row.set_tooltip_text(value);
        chooseFileBtn.set_visible(true);
      } else {
        row.set_selected(presetIdx >= 0 ? presetIdx : 0);
        row.set_subtitle('');
        row.set_tooltip_text(null);
        chooseFileBtn.set_visible(false);
      }

      previewBtn.set_sensitive(value.length > 0);
    } finally {
      syncing = false;
    }
  };

  const openFilePicker = (): void => {
    const dialog = new Gtk.FileDialog({
      title: `Choose Sound for ${title}`,
      modal: true,
    });

    const filters = new Gio.ListStore({ item_type: Gtk.FileFilter.$gtype });
    filters.append(createAudioFileFilter());
    dialog.set_filters(filters);

    const currentValue = settings.get_string(key).trim();
    if (isCustomSoundPath(currentValue)) {
      const resolved = resolveSoundCue(currentValue);
      if (resolved.kind === 'file') {
        const currentFile = Gio.File.new_for_path(resolved.path);
        const parentDir = currentFile.get_parent();
        if (parentDir?.query_exists(null)) {
          dialog.set_initial_folder(parentDir);
        }
      }
    }

    const parentWindow = row.get_root() as Gtk.Window | null;
    dialog.open(parentWindow, null, (_src, res) => {
      if (disposed) {
        return;
      }
      try {
        const chosenFile = dialog.open_finish(res);
        const path = chosenFile?.get_path();
        if (path && path.length > 0) {
          settings.set_string(key, path);
          return;
        }
      } catch {
        // User cancelled file chooser; restore prior selection.
      }
      syncFromSettings();
    });
  };

  syncFromSettings();

  row.connect('notify::selected', () => {
    if (syncing) {
      return;
    }
    const chosen = options[row.get_selected()];
    if (!chosen) {
      return;
    }
    if (chosen.id === CUSTOM_SOUND_OPTION_ID) {
      openFilePicker();
      return;
    }
    if (settings.get_string(key) !== chosen.id) {
      settings.set_string(key, chosen.id);
    }
  });

  chooseFileBtn.connect('clicked', openFilePicker);
  previewBtn.connect('clicked', () => {
    soundPreview.preview(settings.get_string(key));
  });

  const changedId = settings.connect(`changed::${key}`, syncFromSettings);
  registerCleanup(() => {
    disposed = true;
    settings.disconnect(changedId);
  });

  row.add_suffix(chooseFileBtn);
  row.add_suffix(previewBtn);
  return row;
}

export function buildGeneralPage(
  window: Adw.PreferencesWindow,
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesPage {
  const page = new Adw.PreferencesPage({
    title: 'General',
    icon_name: 'preferences-system-symbolic',
  });

  if (!GLib.file_test(getHelperPath(), GLib.FileTest.IS_EXECUTABLE)) {
    const group = new Adw.PreferencesGroup({
      title: `Install transcription helper ${helperVersion}`,
      description: 'Run this command to install the helper version required by this extension.',
    });
    const row = new Adw.ActionRow({
      title: 'Helper installation command',
      subtitle: helperInstallCommand,
      use_markup: false,
    });
    const copy = new Gtk.Button({ label: 'Copy command', valign: Gtk.Align.CENTER });
    copy.connect('clicked', () => {
      copy.get_clipboard().set(helperInstallCommand);
      copy.set_label('Copied');
    });
    row.add_suffix(copy);
    row.set_activatable_widget(copy);
    group.add(row);
    page.add(group);

    const focusId = window.connect('notify::is-active', () => {
      if (window.is_active && GLib.file_test(getHelperPath(), GLib.FileTest.IS_EXECUTABLE)) {
        group.set_title('Transcription Helper');
        group.set_description('');
        row.set_title('Transcription helper installed');
        row.set_subtitle('Choose a language pack in Languages and set a recording shortcut below.');
        row.set_activatable_widget(null);
        copy.set_visible(false);
      }
    });
    registerCleanup(() => window.disconnect(focusId));
  }

  if (!GLib.find_program_in_path('pw-record') && !GLib.find_program_in_path('parec')) {
    page.add(
      new Adw.PreferencesGroup({
        title: 'Install an audio recording tool',
        description:
          'Use your distribution’s package manager to install PipeWire tools (pw-record) or PulseAudio utilities (parec).',
      }),
    );
  }

  // --- Hotkeys & Activation ---
  const shortcutsGroup = new Adw.PreferencesGroup({
    title: 'Shortcuts &amp; Activation',
  });
  shortcutsGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.shortcuts,
      { tooltip: 'Reset shortcuts and activation to defaults' },
      registerCleanup,
    ),
  );

  shortcutsGroup.add(
    createShortcutRow(settings, 'record-hotkey', 'Record Hotkey', undefined, registerCleanup),
  );
  shortcutsGroup.add(
    createShortcutRow(settings, 'cancel-hotkey', 'Cancel Hotkey', undefined, registerCleanup),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'toggle-postprocess-hotkey',
      'Toggle Refining',
      undefined,
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'toggle-translate-hotkey',
      'Toggle Translation',
      undefined,
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'cycle-preset-hotkey',
      'Switch Prompt Preset',
      undefined,
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createShortcutRow(
      settings,
      'cycle-provider-preset-hotkey',
      'Switch Provider Preset',
      undefined,
      registerCleanup,
    ),
  );
  shortcutsGroup.add(
    createChoiceComboRow(
      settings,
      'activation-mode',
      'Activation Mode',
      undefined,
      ACTIVATION_MODES,
      registerCleanup,
    ),
  );

  page.add(shortcutsGroup);

  // --- Audio ---
  const audioGroup = new Adw.PreferencesGroup({
    title: 'Audio',
  });

  let micSources: MicSource[] = [{ id: '', label: 'Default (System)' }];
  const savedMic = settings.get_string('mic-device');
  if (savedMic.length > 0) {
    micSources.push({ id: savedMic, label: savedMic });
  }

  const micRow = new Adw.ComboRow({
    title: 'Microphone',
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
  const audioHeaderBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 4,
    valign: Gtk.Align.CENTER,
  });
  audioHeaderBox.append(refreshMicButton);
  audioHeaderBox.append(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.audio,
      { tooltip: 'Reset audio settings to defaults' },
      registerCleanup,
    ),
  );
  audioGroup.set_header_suffix(audioHeaderBox);
  audioGroup.add(micRow);

  const maxDurationRow = new Adw.SpinRow({
    title: 'Maximum Recording Duration (s)',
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

  const duckingEnabledRow = new Adw.SwitchRow({
    title: 'Lower Volume While Recording',
    subtitle: 'Smoothly reduce system audio output so playback does not interfere with dictation',
  });
  settings.bind(
    'audio-ducking-enabled',
    duckingEnabledRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  audioGroup.add(duckingEnabledRow);

  const duckingVolumeRow = createDuckingVolumeRow(settings, registerCleanup);
  settings.bind('audio-ducking-enabled', duckingVolumeRow, 'sensitive', Gio.SettingsBindFlags.GET);
  audioGroup.add(duckingVolumeRow);

  page.add(audioGroup);
  refreshMics();

  // --- Sound Cues ---
  const soundPreview = new SoundPreviewPlayer();
  registerCleanup(() => {
    soundPreview.destroy();
  });

  const soundCuesGroup = new Adw.PreferencesGroup({
    title: 'Sound Cues',
  });
  soundCuesGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.soundCues,
      { tooltip: 'Reset sound cue settings to defaults' },
      registerCleanup,
    ),
  );

  const soundCuesEnabledRow = new Adw.SwitchRow({
    title: 'Play Sound Cues',
  });
  settings.bind('sound-cues-enabled', soundCuesEnabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  soundCuesGroup.add(soundCuesEnabledRow);

  const startCueRow = createSoundCueRow(
    settings,
    'sound-cue-start',
    'Recording Started',
    soundPreview,
    registerCleanup,
  );
  const stopCueRow = createSoundCueRow(
    settings,
    'sound-cue-stop',
    'Recording Stopped',
    soundPreview,
    registerCleanup,
  );
  const completeCueRow = createSoundCueRow(
    settings,
    'sound-cue-complete',
    'Dictation Completed',
    soundPreview,
    registerCleanup,
  );

  for (const cueRow of [startCueRow, stopCueRow, completeCueRow]) {
    settings.bind('sound-cues-enabled', cueRow, 'sensitive', Gio.SettingsBindFlags.GET);
    soundCuesGroup.add(cueRow);
  }

  page.add(soundCuesGroup);

  // --- Output & Paste ---
  const outputGroup = new Adw.PreferencesGroup({
    title: 'Output &amp; Paste',
    description:
      'Direct Paste works in all apps; Direct Type uses Wayland text input where supported.',
  });
  outputGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.output,
      { tooltip: 'Reset output and paste settings to defaults' },
      registerCleanup,
    ),
  );

  outputGroup.add(
    createChoiceComboRow(
      settings,
      'output-mode',
      'Output Mode',
      undefined,
      OUTPUT_MODES,
      registerCleanup,
    ),
  );

  const preserveClipboardRow = new Adw.SwitchRow({
    title: 'Keep Text in Clipboard',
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

  // --- Floating Pill ---
  const pillGroup = new Adw.PreferencesGroup({
    title: 'Floating Pill',
  });
  pillGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.pill,
      { tooltip: 'Reset floating pill settings to defaults' },
      registerCleanup,
    ),
  );

  pillGroup.add(
    createChoiceComboRow(
      settings,
      'pill-position',
      'Position',
      undefined,
      PILL_POSITIONS,
      registerCleanup,
    ),
  );

  pillGroup.add(
    createChoiceComboRow(
      settings,
      'pill-visualizer-style',
      'Voice Animation',
      'Visual style shown in the pill while recording',
      PILL_VISUALIZER_STYLES,
      registerCleanup,
    ),
  );

  pillGroup.add(createVisualizerSensitivityRow(settings, registerCleanup));

  pillGroup.add(createVisualizerPreviewRow(settings, registerCleanup));

  const livePreviewRow = new Adw.SwitchRow({
    title: 'Live Text Preview',
  });
  settings.bind('live-preview-enabled', livePreviewRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  pillGroup.add(livePreviewRow);

  const previewMaxLinesRow = new Adw.SpinRow({
    title: 'Live Preview Max Lines',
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
  pillGroup.add(previewMaxLinesRow);

  const previewWidthRow = new Adw.SpinRow({
    title: 'Live Preview Width',
    adjustment: new Gtk.Adjustment({
      lower: 240,
      upper: 640,
      step_increment: 10,
      page_increment: 50,
      value: settings.get_int('live-preview-width'),
    }),
  });
  settings.bind('live-preview-width', previewWidthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  pillGroup.add(previewWidthRow);

  const previewCenterRow = new Adw.SwitchRow({
    title: 'Center Single-Line Preview',
    subtitle: 'The line glides as it grows; longer text aligns by its direction',
  });
  settings.bind('live-preview-center', previewCenterRow, 'active', Gio.SettingsBindFlags.DEFAULT);
  pillGroup.add(previewCenterRow);

  pillGroup.add(createPreviewFontRow(settings, registerCleanup));

  const previewLineHeightRow = new Adw.SpinRow({
    title: 'Live Preview Line Height',
    digits: 1,
    adjustment: new Gtk.Adjustment({
      lower: 0.8,
      upper: 2,
      step_increment: 0.1,
      page_increment: 0.1,
      value: settings.get_double('live-preview-line-height'),
    }),
  });
  settings.bind(
    'live-preview-line-height',
    previewLineHeightRow,
    'value',
    Gio.SettingsBindFlags.DEFAULT,
  );
  pillGroup.add(previewLineHeightRow);

  pillGroup.add(
    createChoiceComboRow(
      settings,
      'live-preview-animation',
      'Live Preview Text Animation',
      'How new words appear',
      PREVIEW_ANIMATIONS,
      registerCleanup,
    ),
  );

  page.add(pillGroup);

  // --- Top Panel Indicator ---
  const panelGroup = new Adw.PreferencesGroup({
    title: 'Top Panel Indicator',
  });
  panelGroup.set_header_suffix(
    createGroupResetButton(
      settings,
      SETTINGS_GROUPS.panel,
      { tooltip: 'Reset top panel indicator settings to defaults' },
      registerCleanup,
    ),
  );

  const panelIndicatorRow = new Adw.SwitchRow({
    title: 'Show Top Panel Indicator',
  });
  settings.bind(
    'panel-indicator-enabled',
    panelIndicatorRow,
    'active',
    Gio.SettingsBindFlags.DEFAULT,
  );
  panelGroup.add(panelIndicatorRow);

  panelGroup.add(
    createChoiceComboRow(
      settings,
      'panel-indicator-box',
      'Panel Section',
      undefined,
      PANEL_BOXES,
      registerCleanup,
    ),
  );

  const panelOffsetRow = new Adw.SpinRow({
    title: 'Position Offset',
    subtitle: '0 = leftmost',
    adjustment: new Gtk.Adjustment({
      lower: 0,
      upper: 30,
      step_increment: 1,
      page_increment: 5,
      value: settings.get_int('panel-indicator-offset'),
    }),
  });
  settings.bind('panel-indicator-offset', panelOffsetRow, 'value', Gio.SettingsBindFlags.DEFAULT);
  panelGroup.add(panelOffsetRow);

  page.add(panelGroup);

  // --- Reset All ---
  page.add(createResetAllGroup(settings, registerCleanup));

  return page;
}
