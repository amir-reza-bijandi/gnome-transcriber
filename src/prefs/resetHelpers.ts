import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import { ALL_RESETTABLE_SETTINGS_KEYS, hasModifiedSetting } from '../core/settingsKeys.js';

export interface ResetConfirmOptions {
  readonly heading: string;
  readonly body: string;
  readonly confirmLabel?: string;
}

export interface GroupResetButtonOptions {
  readonly tooltip: string;
  readonly confirm?: ResetConfirmOptions;
}

export function isSettingModified(settings: Gio.Settings, key: string): boolean {
  const defaultVal = settings.get_default_value(key);
  if (!defaultVal) {
    return settings.get_user_value(key) !== null;
  }
  return !settings.get_value(key).equal(defaultVal);
}

export function resetSettingsKeys(settings: Gio.Settings, keys: readonly string[]): void {
  for (const key of keys) {
    settings.reset(key);
  }
}

function presentResetConfirmDialog(
  parent: Gtk.Widget,
  confirm: ResetConfirmOptions,
  onConfirm: () => void,
): void {
  const dialog = new Adw.AlertDialog({
    heading: confirm.heading,
    body: confirm.body,
  });
  dialog.add_response('cancel', 'Cancel');
  dialog.add_response('reset', confirm.confirmLabel ?? 'Reset');
  dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
  dialog.set_default_response('cancel');
  dialog.set_close_response('cancel');

  dialog.connect('response', (_dlg, response: string) => {
    if (response === 'reset') {
      onConfirm();
    }
  });

  dialog.present(parent);
}

function bindModifiedSensitivity(
  settings: Gio.Settings,
  keys: readonly string[],
  widget: Gtk.Widget,
  registerCleanup: (fn: () => void) => void,
): void {
  const sync = (): void => {
    widget.set_sensitive(hasModifiedSetting(keys, (key) => isSettingModified(settings, key)));
  };

  sync();

  const signalIds = keys.map((key) => settings.connect(`changed::${key}`, sync));
  registerCleanup(() => {
    for (const id of signalIds) {
      settings.disconnect(id);
    }
  });
}

/**
 * Creates a flat Adwaita undo button for an Adw.PreferencesGroup header suffix.
 * Stays dimmed/insensitive when every key in the group is already at its default value.
 */
export function createGroupResetButton(
  settings: Gio.Settings,
  keys: readonly string[],
  options: GroupResetButtonOptions,
  registerCleanup: (fn: () => void) => void,
): Gtk.Button {
  const button = new Gtk.Button({
    icon_name: 'edit-undo-symbolic',
    tooltip_text: options.tooltip,
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });

  bindModifiedSensitivity(settings, keys, button, registerCleanup);

  button.connect('clicked', () => {
    if (options.confirm) {
      presentResetConfirmDialog(button, options.confirm, () => {
        resetSettingsKeys(settings, keys);
      });
      return;
    }
    resetSettingsKeys(settings, keys);
  });

  return button;
}

/**
 * Creates the bottom "Reset All Settings" PreferencesGroup with an Adw.AlertDialog confirmation.
 */
export function createResetAllGroup(
  settings: Gio.Settings,
  registerCleanup: (fn: () => void) => void,
): Adw.PreferencesGroup {
  const group = new Adw.PreferencesGroup();

  const row = new Adw.ActionRow({
    title: 'Reset All Settings',
    subtitle:
      'Restore all preferences to defaults. Downloaded models, history, and API keys are kept.',
  });

  const resetBtn = new Gtk.Button({
    label: 'Reset…',
    valign: Gtk.Align.CENTER,
    css_classes: ['destructive-action'],
  });

  bindModifiedSensitivity(settings, ALL_RESETTABLE_SETTINGS_KEYS, resetBtn, registerCleanup);

  resetBtn.connect('clicked', () => {
    presentResetConfirmDialog(
      resetBtn,
      {
        heading: 'Reset All Settings?',
        body: 'All shortcuts, audio, pill, language mode, and post-processing preferences (including custom presets) will be restored to their defaults. Downloaded models, history, and saved API keys will not be deleted.',
        confirmLabel: 'Reset All',
      },
      () => {
        resetSettingsKeys(settings, ALL_RESETTABLE_SETTINGS_KEYS);
      },
    );
  });

  row.add_suffix(resetBtn);
  group.add(row);
  return group;
}
