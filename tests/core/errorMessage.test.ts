import { describe, expect, it } from 'vitest';
import { MAX_OSD_ERROR_LENGTH, formatOsdErrorMessage } from '../../src/core/errorMessage.js';

describe('formatOsdErrorMessage', () => {
  it('falls back to default message when input is missing or blank', () => {
    expect(formatOsdErrorMessage()).toBe('Transcription failed');
    expect(formatOsdErrorMessage(null)).toBe('Transcription failed');
    expect(formatOsdErrorMessage('   \n\t  ')).toBe('Transcription failed');
  });

  it('normalizes internal newlines and repeated whitespace', () => {
    expect(formatOsdErrorMessage('  Worker   exited\nwith   code 1  ')).toBe(
      'Worker exited with code 1',
    );
  });

  it('truncates messages exceeding maxLength with an ellipsis', () => {
    const longMessage = 'a'.repeat(MAX_OSD_ERROR_LENGTH + 20);
    const formatted = formatOsdErrorMessage(longMessage);
    expect(formatted.length).toBe(MAX_OSD_ERROR_LENGTH);
    expect(formatted.endsWith('…')).toBe(true);
  });
});
