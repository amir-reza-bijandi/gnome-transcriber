import type { HistoryEntry, PostProcessProvider } from './types.js';

const PROVIDER_LABELS: Readonly<Record<PostProcessProvider, string>> = {
  openai: 'OpenAI',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
};

export interface HistoryBadgeInfo {
  label: string;
  cssClass: string;
}

export interface HistoryPostProcessAction {
  visible: boolean;
  label: 'Post-Process' | 'Retry Post-Processing';
}

function resolveStepLabel(
  entry: HistoryEntry,
): 'Refined & Translated' | 'Refined' | 'Translated' | null {
  const hasRefine = Boolean(entry.promptPresetName && entry.promptPresetName.trim().length > 0);
  const hasTranslate = Boolean(entry.translatedTo && entry.translatedTo.trim().length > 0);
  if (hasRefine && hasTranslate) {
    return 'Refined & Translated';
  }
  if (hasRefine) {
    return 'Refined';
  }
  if (hasTranslate) {
    return 'Translated';
  }
  return null;
}

export function getHistoryBadge(entry: HistoryEntry): HistoryBadgeInfo {
  switch (entry.status) {
    case 'ok':
      if (entry.processedText && entry.processedText.trim().length > 0) {
        return { label: resolveStepLabel(entry) ?? 'Post-processed', cssClass: 'success' };
      }
      return { label: 'Raw', cssClass: 'dim-label' };
    case 'postprocess_failed':
      return { label: 'Post-process failed', cssClass: 'warning' };
    case 'transcription_failed':
      return { label: 'Failed', cssClass: 'error' };
  }
}

export function getHistoryProcessedPaneTitle(entry: HistoryEntry): string {
  return resolveStepLabel(entry) ?? 'Processed';
}

export function getHistoryPostProcessAction(entry: HistoryEntry): HistoryPostProcessAction {
  if (entry.rawText.trim().length === 0) {
    return { visible: false, label: 'Post-Process' };
  }
  const hasProcessed = Boolean(entry.processedText && entry.processedText.trim().length > 0);
  if (hasProcessed || entry.status === 'postprocess_failed') {
    return { visible: true, label: 'Retry Post-Processing' };
  }
  return { visible: true, label: 'Post-Process' };
}

export function formatHistoryProviderMeta(entry: HistoryEntry): string | null {
  const providerLabel =
    entry.providerPresetName?.trim() || (entry.provider ? PROVIDER_LABELS[entry.provider] : '');
  const model = entry.model?.trim() || '';
  const promptPresetName = entry.promptPresetName?.trim() || '';
  const translatedTo = entry.translatedTo?.trim() || '';

  const parts: string[] = [];
  if (providerLabel.length > 0 && model.length > 0) {
    parts.push(`${providerLabel} (${model})`);
  } else if (providerLabel.length > 0) {
    parts.push(providerLabel);
  } else if (model.length > 0) {
    parts.push(model);
  }

  if (promptPresetName.length > 0) {
    parts.push(promptPresetName);
  }

  if (translatedTo.length > 0) {
    parts.push(`→ ${translatedTo}`);
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}
