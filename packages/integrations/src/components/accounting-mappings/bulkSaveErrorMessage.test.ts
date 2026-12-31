import { describe, expect, it, vi } from 'vitest';

import { bulkSaveErrorMessage, isConnectionLostError } from './bulkSaveErrorMessage';

const t = vi.fn((key: string) => key);

describe('bulkSaveErrorMessage', () => {
  it.each([
    ['Chrome', new TypeError('Failed to fetch')],
    ['Firefox', new TypeError('NetworkError when attempting to fetch resource.')],
    ['Safari', new TypeError('Load failed')],
    ['a gateway error page', new Error('An unexpected response was received from the server.')]
  ])('replaces the message from %s', (_source, error) => {
    expect(isConnectionLostError(error)).toBe(true);
    expect(bulkSaveErrorMessage(error, t)).toBe('integrations.accounting.bulk.status.connectionLost');
  });

  it('leaves an ordinary error unchanged', () => {
    const error = new Error('Permission denied: You do not have permission to manage accounting mappings.');
    expect(isConnectionLostError(error)).toBe(false);
    expect(bulkSaveErrorMessage(error, t)).toBe(error.message);
  });
});
