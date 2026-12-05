import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import type { PromptPreset } from '../postprocess/index.js';

const DEFAULT_NEW_PROMPT_TEMPLATE =
  'Clean up the dictated transcription by fixing punctuation, capitalization, and obvious speech-to-text errors while preserving the speaker’s wording, language, and tone. Output only the cleaned text.';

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
    spacing: 18,
    margin_top: 16,
    margin_bottom: 16,
    margin_start: 16,
    margin_end: 16,
  });

  const nameGroup = new Adw.PreferencesGroup();
  const nameRow = new Adw.EntryRow({
    title: 'Name',
    text: existing?.name ?? '',
    activates_default: false,
  });
  nameGroup.add(nameRow);
  contentBox.append(nameGroup);

  const promptGroup = new Adw.PreferencesGroup({
    title: 'System Prompt',
  });

  const promptBuffer = new Gtk.TextBuffer();
  promptBuffer.set_text(
    mode === 'edit' ? (existing?.prompt ?? '') : DEFAULT_NEW_PROMPT_TEMPLATE,
    -1,
  );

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
    min_content_height: 180,
    max_content_height: 300,
    propagate_natural_height: true,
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

  promptGroup.add(promptEditorRow);
  contentBox.append(promptGroup);

  toolbarView.set_content(contentBox);
  dialog.set_child(toolbarView);

  const getPromptText = (): string =>
    promptBuffer.get_text(promptBuffer.get_start_iter(), promptBuffer.get_end_iter(), true);

  const updateSaveSensitive = (): void => {
    const hasName = nameRow.get_text().trim().length > 0;
    const hasPrompt = getPromptText().trim().length > 0;
    saveBtn.set_sensitive(hasName && hasPrompt);
  };
  updateSaveSensitive();

  nameRow.connect('changed', () => {
    updateSaveSensitive();
  });

  promptBuffer.connect('changed', () => {
    updateSaveSensitive();
  });

  saveBtn.connect('clicked', () => {
    const trimmedName = nameRow.get_text().trim();
    const prompt = getPromptText();
    if (trimmedName.length === 0 || prompt.trim().length === 0) {
      return;
    }
    onSave({ name: trimmedName, prompt });
    dialog.close();
  });

  cancelBtn.connect('clicked', () => {
    dialog.close();
  });

  dialog.present(anchor);
  nameRow.grab_focus();
}
