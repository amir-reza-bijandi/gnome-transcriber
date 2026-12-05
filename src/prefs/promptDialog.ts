import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import type { PromptPreset } from '../postprocess/index.js';

export interface PromptDialogResult {
  name: string;
  prompt: string;
}

export interface PromptDialogOptions {
  anchor: Gtk.Widget;
  mode: 'add' | 'edit';
  existing?: PromptPreset;
  onSave: (result: PromptDialogResult) => void;
}

export function openPromptDialog(options: PromptDialogOptions): void {
  const { anchor, mode, existing, onSave } = options;

  const dialog = new Adw.Dialog({
    title: mode === 'add' ? 'Add Prompt' : 'Edit Prompt',
    content_width: 500,
    content_height: 440,
  });

  const toolbarView = new Adw.ToolbarView();
  const headerBar = new Adw.HeaderBar({
    show_start_title_buttons: false,
    show_end_title_buttons: false,
  });

  const cancelBtn = new Gtk.Button({
    label: 'Cancel',
  });
  const saveBtn = new Gtk.Button({
    label: mode === 'add' ? 'Add' : 'Save',
    css_classes: ['suggested-action'],
  });
  headerBar.pack_start(cancelBtn);
  headerBar.pack_end(saveBtn);
  toolbarView.add_top_bar(headerBar);

  const contentBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 12,
    margin_top: 16,
    margin_bottom: 16,
    margin_start: 16,
    margin_end: 16,
  });

  const formGroup = new Adw.PreferencesGroup();

  const nameRow = new Adw.EntryRow({
    title: 'Name',
    text: existing?.name ?? '',
    activates_default: false,
  });

  const promptBuffer = new Gtk.TextBuffer();
  promptBuffer.set_text(existing?.prompt ?? '', -1);

  const promptTextView = new Gtk.TextView({
    buffer: promptBuffer,
    wrap_mode: Gtk.WrapMode.WORD_CHAR,
    top_margin: 12,
    bottom_margin: 12,
    left_margin: 12,
    right_margin: 12,
    css_classes: ['inline'],
  });

  const promptScrolled = new Gtk.ScrolledWindow({
    min_content_height: 200,
    max_content_height: 300,
    vexpand: true,
    hexpand: true,
    has_frame: false,
    child: promptTextView,
  });

  const promptEditorRow = new Adw.PreferencesRow({
    activatable: false,
    focusable: false,
    overflow: Gtk.Overflow.HIDDEN,
    child: promptScrolled,
  });

  formGroup.add(nameRow);
  formGroup.add(promptEditorRow);
  contentBox.append(formGroup);

  toolbarView.set_content(contentBox);
  dialog.set_child(toolbarView);

  const updateSaveSensitive = (): void => {
    saveBtn.set_sensitive(nameRow.get_text().trim().length > 0);
  };
  updateSaveSensitive();

  nameRow.connect('changed', () => {
    updateSaveSensitive();
  });

  saveBtn.connect('clicked', () => {
    const trimmedName = nameRow.get_text().trim();
    if (trimmedName.length === 0) {
      return;
    }
    const prompt = promptBuffer.get_text(
      promptBuffer.get_start_iter(),
      promptBuffer.get_end_iter(),
      true,
    );
    onSave({ name: trimmedName, prompt });
    dialog.close();
  });

  cancelBtn.connect('clicked', () => {
    dialog.close();
  });

  dialog.present(anchor);
  nameRow.grab_focus();
}
