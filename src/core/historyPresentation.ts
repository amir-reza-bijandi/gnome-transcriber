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

export function getHistoryBadge(entry: HistoryEntry): HistoryBadgeInfo {
  switch (entry.status) {
    case 'ok':
      if (entry.processedText && entry.processedText.trim().length > 0) {
        return { label: 'Post-processed', cssClass: 'success' };
      }
      return { label: 'Raw', cssClass: 'dim-label' };
    case 'postprocess_failed':
      return { label: 'Post-process failed', cssClass: 'warning' };
    case 'transcription_failed':
      return { label: 'Failed', cssClass: 'error' };
  }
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

  if (providerLabel.length > 0 && model.length > 0) {
    return `${providerLabel} (${model})`;
  }
  if (providerLabel.length > 0) {
    return providerLabel;
  }
  if (model.length > 0) {
    return model;
  }
  return null;
}
