import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entraRouteErrorMessage } from '@ee/app/api/integrations/entra/_errors';
import {
  EntraOperatorError,
  classifyDirectTransportError,
  isEntraOperatorError,
  isTimeoutError,
} from '@ee/lib/integrations/entra/entraOperatorError';

describe('entraRouteErrorMessage', () => {
  const context = { tenantId: 'tenant-1', route: '/api/integrations/entra/sync/preflight' };
  const fallback = 'Entra preflight failed.';
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  it('passes through a message written for an operator', () => {
    const error = new EntraOperatorError(
      'timeout',
      'CIPP did not answer within 20 seconds. It may still be gathering the directory — try again in a moment.'
    );

    expect(entraRouteErrorMessage(error, fallback, context)).toContain('20 seconds');
    expect(log).not.toHaveBeenCalled();
  });

  it('T004 sends a safe fallback and logs redacted exception details once', () => {
    const error = Object.assign(new TypeError('Socket closed with Bearer message-token'), {
      config: { headers: { Authorization: 'Bearer config-token' } },
      cause: new Error('cause-secret'),
    });
    error.stack = 'TypeError: Socket closed with Bearer message-token\n    at preview (/service.ts:42:3)\n    at retry (Bearer stack-token)';
    expect(entraRouteErrorMessage(error, fallback, context)).toBe(fallback);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[integrations/entra] Route failed', {
      ...context,
      fallback,
      name: 'TypeError',
      message: 'Socket closed with Bearer <redacted>',
      stack: expect.stringContaining('at preview (/service.ts:42:3)'),
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/message-token|stack-token|config-token|cause-secret/);
  });

  it('redacts credential assignments in a stack and safely handles non-Error values', () => {
    const error = new Error('Provider failed');
    error.stack = 'custom stack containing client%5Fsecret%3Dsecret-in-stack';
    expect(entraRouteErrorMessage(error, fallback, context)).toBe(fallback);
    expect(entraRouteErrorMessage('refresh_token=secret-in-string', fallback, context)).toBe(fallback);
    expect(entraRouteErrorMessage(
      '{"token":"secret-in-json","cookie":"secret-in-cookie","auth":"Bearer%20secret-in-bearer"}',
      fallback,
      context
    )).toBe(fallback);
    const circular = { secret: 'secret-in-object', cause: {} };
    circular.cause = circular;
    expect(entraRouteErrorMessage(circular, fallback, context)).toBe(fallback);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret-in-/);
  });

  it('keeps the legacy allowlist working', () => {
    const error = new Error('No active Entra connection exists for this tenant.');
    expect(entraRouteErrorMessage(error, fallback, context)).toBe(
      'No active Entra connection exists for this tenant.'
    );
    expect(log).not.toHaveBeenCalled();
  });

  it('recognises the error across a duplicated module instance', () => {
    // EE and CE can load the same file twice, which defeats instanceof — the
    // adapters and the route would then disagree about what is safe to show.
    const lookalike = Object.assign(new Error('CIPP rejected the stored API credential.'), {
      name: 'EntraOperatorError',
      code: 'credential-rejected',
    });

    expect(isEntraOperatorError(lookalike)).toBe(true);
    expect(entraRouteErrorMessage(lookalike, fallback, context)).toContain('rejected');
  });
});

describe('classifyDirectTransportError', () => {
  it.each([
    [{ code: 'ESOCKETTIMEDOUT' }, 'timeout'],
    [{ code: 'CERT_HAS_EXPIRED' }, 'tls'],
    [{ code: 'ERR_NETWORK', cause: { code: 'ENOTFOUND' } }, 'dns'],
    [{ cause: { cause: { code: 'ECONNRESET' } } }, 'network'],
    [{ code: 'UNKNOWN', cause: { code: 'UNKNOWN_CAUSE' } }, undefined],
    [{ response: { status: 403 }, cause: { code: 'ENOTFOUND' } }, undefined],
    [{ cause: { cause: { cause: { code: 'ENOTFOUND' } } } }, undefined],
  ])('classifies %j as %s', (error, cause) => {
    expect(classifyDirectTransportError(error)).toBe(cause);
  });

  it('stops when a cause chain is cyclic', () => {
    const failure = new Error('Unexpected failure');
    failure.cause = failure;
    expect(classifyDirectTransportError(failure)).toBeUndefined();
  });
});

describe('isTimeoutError', () => {
  it('separates running out of time from being told no', () => {
    // What axios raises when its own timeout fires, and what a socket timeout
    // surfaces as. Neither carries a response.
    expect(isTimeoutError({ code: 'ECONNABORTED' })).toBe(true);
    expect(isTimeoutError({ code: 'ETIMEDOUT' })).toBe(true);

    expect(isTimeoutError({ code: 'ERR_BAD_REQUEST', response: { status: 401 } })).toBe(false);
    expect(isTimeoutError(new Error('boom'))).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
  });
});
