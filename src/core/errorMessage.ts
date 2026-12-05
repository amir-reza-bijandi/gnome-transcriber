export const MAX_OSD_ERROR_LENGTH = 96;

const DEFAULT_ERROR_MESSAGE = 'Transcription failed';

export function formatOsdErrorMessage(
  message?: string | null,
  maxLength = MAX_OSD_ERROR_LENGTH,
): string {
  const normalized = (message ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return DEFAULT_ERROR_MESSAGE;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
