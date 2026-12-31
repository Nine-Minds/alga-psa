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

  it.each([
    'upstream connect error or disconnect/reset before headers. reset reason: connection termination',
    'upstream connect error or disconnect/reset before headers. reset reason: overflow',
    'upstream connect error or disconnect/reset before headers. retried and the latest reset reason: remote connection failure, transport failure reason: delayed connect error: 111',
    'upstream_reset_before_response_started',
    'upstream_reset_before_response_started{connection_termination}',
    'upstream request timeout',
    'no healthy upstream',
    'stream timeout',
    'Bad Gateway',
    'Service Unavailable',
    'Gateway Timeout',
    'Gateway Time-out',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout',
    '504 Gateway Time-out',
    'error code: 502',
    'error code: 503',
    'error code: 504',
    'error code: 520',
    'error code: 521',
    'error code: 522',
    'error code: 523',
    'error code: 524',
    'error code: 525',
    'error code: 526',
    'error code: 527',
    '  BAD GATEWAY\r\n',
    'Upstream Request Timeout\n',
    ''
  ])('replaces the plain-text gateway body %j', (body) => {
    const error = new Error(body);
    expect(isConnectionLostError(error)).toBe(true);
    expect(bulkSaveErrorMessage(error, t)).toBe('integrations.accounting.bulk.status.connectionLost');
  });

  it.each([
    'Permission denied: You do not have permission to manage accounting mappings.',
    'A mapping already exists for this entity.',
    'QuickBooks returned 503 Service Unavailable for item 12',
    'Service Unavailable for item 12',
    'The QuickBooks request hit a timeout',
    'QuickBooks said: upstream request timeout',
    'Sync failed: upstream connect error or disconnect/reset before headers',
    '500 Internal Server Error',
    'error code: 1020',
    'Server action not found.'
  ])('leaves %j unchanged', (message) => {
    const error = new Error(message);
    expect(isConnectionLostError(error)).toBe(false);
    expect(bulkSaveErrorMessage(error, t)).toBe(message);
  });
});
