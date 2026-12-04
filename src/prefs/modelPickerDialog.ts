import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import {
  filterModels,
  type ModelListConfig,
  type ModelOption,
  type PostProcessCancellable,
  type PostProcessor,
} from '../postprocess/index.js';

const MAX_VISIBLE_MODELS = 50;

export interface ModelPickerDialogOptions {
  anchor: Gtk.Widget;
  config: ModelListConfig;
  currentModel: string;
  postProcessor: PostProcessor;
  cache: Map<string, ModelOption[]>;
  wrapCancellable: (gio: Gio.Cancellable) => PostProcessCancellable;
  onSelect: (modelId: string) => void;
}

export function openModelPickerDialog(options: ModelPickerDialogOptions): void {
  const { anchor, config, currentModel, postProcessor, cache, wrapCancellable, onSelect } = options;
  const cacheKey = `${config.provider}::${config.baseUrl.trim()}`;

  const dialog = new Adw.Dialog({
    title: 'Select Model',
    content_width: 440,
    content_height: 460,
  });

  const toolbarView = new Adw.ToolbarView();
  const headerBar = new Adw.HeaderBar({
    show_end_title_buttons: true,
  });

  const refreshSpinner = new Gtk.Spinner({
    valign: Gtk.Align.CENTER,
    visible: false,
  });
  const refreshBtn = new Gtk.Button({
    icon_name: 'view-refresh-symbolic',
    tooltip_text: 'Refresh model list',
    valign: Gtk.Align.CENTER,
    css_classes: ['flat'],
  });
  headerBar.pack_start(refreshBtn);
  headerBar.pack_start(refreshSpinner);
  toolbarView.add_top_bar(headerBar);

  const contentBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 10,
    margin_top: 12,
    margin_bottom: 12,
    margin_start: 12,
    margin_end: 12,
  });

  const searchEntry = new Gtk.SearchEntry({
    placeholder_text: 'Search models…',
    hexpand: true,
  });
  contentBox.append(searchEntry);

  const statusLabel = new Gtk.Label({
    label: '',
    xalign: 0,
    wrap: true,
    css_classes: ['caption', 'dim-label'],
  });
  contentBox.append(statusLabel);

  const listBox = new Gtk.ListBox({
    selection_mode: Gtk.SelectionMode.NONE,
    css_classes: ['boxed-list'],
  });

  const scrolled = new Gtk.ScrolledWindow({
    hscrollbar_policy: Gtk.PolicyType.NEVER,
    vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
    max_content_height: 320,
    vexpand: true,
    hexpand: true,
    child: listBox,
  });
  contentBox.append(scrolled);

  toolbarView.set_content(contentBox);
  dialog.set_child(toolbarView);

  let closed = false;
  let fetchCancellable: Gio.Cancellable | null = null;
  let allModels: ModelOption[] = cache.get(cacheKey) ?? [];
  let lastError: string | null = null;
  let isFetching = false;

  const clearList = (): void => {
    let child = listBox.get_first_child();
    while (child !== null) {
      const next = child.get_next_sibling();
      listBox.remove(child);
      child = next;
    }
  };

  const renderList = (): void => {
    clearList();

    if (isFetching && allModels.length === 0) {
      statusLabel.remove_css_class('error');
      statusLabel.add_css_class('dim-label');
      statusLabel.set_label('Fetching models…');
      const loadingRow = new Adw.ActionRow({
        title: 'Fetching models from provider…',
        activatable: false,
      });
      listBox.append(loadingRow);
      return;
    }

    if (lastError !== null) {
      statusLabel.remove_css_class('dim-label');
      statusLabel.add_css_class('error');
      statusLabel.set_label(lastError);
    } else {
      statusLabel.remove_css_class('error');
      statusLabel.add_css_class('dim-label');
    }

    const query = searchEntry.get_text();
    const { items, totalMatches } = filterModels(allModels, query, MAX_VISIBLE_MODELS);

    if (lastError === null) {
      if (allModels.length === 0) {
        statusLabel.set_label('No models returned by provider.');
      } else if (totalMatches > items.length) {
        statusLabel.set_label(
          `Showing ${items.length} of ${totalMatches} matching models (${allModels.length} total). Refine search to narrow results.`,
        );
      } else if (query.trim().length > 0) {
        statusLabel.set_label(`${totalMatches} matching model${totalMatches === 1 ? '' : 's'}`);
      } else {
        statusLabel.set_label(`${allModels.length} model${allModels.length === 1 ? '' : 's'}`);
      }
    }

    if (items.length === 0) {
      const emptyRow = new Adw.ActionRow({
        title: allModels.length === 0 ? 'No models available' : `No models match "${query.trim()}"`,
        activatable: false,
      });
      listBox.append(emptyRow);
      return;
    }

    const normalizedCurrent = currentModel.trim();
    for (const model of items) {
      const row = new Adw.ActionRow({
        use_markup: false,
        activatable: true,
      });
      row.set_title(model.id);
      if (model.label && model.label !== model.id) {
        row.set_subtitle(model.label);
      }
      if (model.id === normalizedCurrent) {
        row.add_suffix(
          new Gtk.Image({
            icon_name: 'object-select-symbolic',
            valign: Gtk.Align.CENTER,
          }),
        );
      }
      row.connect('activated', () => {
        onSelect(model.id);
        dialog.close();
      });
      listBox.append(row);
    }
  };

  const fetchModels = (): void => {
    fetchCancellable?.cancel();
    const cancellable = new Gio.Cancellable();
    fetchCancellable = cancellable;

    isFetching = true;
    lastError = null;
    refreshBtn.set_sensitive(false);
    refreshSpinner.set_visible(true);
    refreshSpinner.start();
    renderList();

    void postProcessor
      .listModels(config, wrapCancellable(cancellable))
      .then((models) => {
        if (closed || cancellable.is_cancelled()) {
          return;
        }
        allModels = models;
        cache.set(cacheKey, models);
        lastError = null;
      })
      .catch((err: unknown) => {
        if (closed || cancellable.is_cancelled()) {
          return;
        }
        lastError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (fetchCancellable === cancellable) {
          fetchCancellable = null;
        }
        isFetching = false;
        if (!closed) {
          refreshSpinner.stop();
          refreshSpinner.set_visible(false);
          refreshBtn.set_sensitive(true);
          renderList();
        }
      });
  };

  searchEntry.connect('search-changed', () => {
    renderList();
  });

  refreshBtn.connect('clicked', () => {
    fetchModels();
  });

  dialog.connect('closed', () => {
    closed = true;
    fetchCancellable?.cancel();
    fetchCancellable = null;
  });

  dialog.present(anchor);
  searchEntry.grab_focus();

  if (allModels.length > 0) {
    renderList();
  } else {
    fetchModels();
  }
}
