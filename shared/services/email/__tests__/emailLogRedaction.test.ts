import { format } from 'node:util';
import { describe, expect, it } from 'vitest';
import { describeErrorForLog, describeProviderConfigForLog } from '../emailLogRedaction';

const SECRET = 'dummy-helper-secret-31f0aa';

describe('T7: describeProviderConfigForLog', () => {
  it('keeps named diagnostics and drops unknown, nested and label values', () => {
    const projected = describeProviderConfigForLog({
      project_id: 'log-project',
      pubsub_topic_name: 'log-topic',
      pubsub_subscription_name: 'log-subscription',
      history_id: 42,
      watch_expiration: new Date('2030-01-01T00:00:00.000Z'),
      token_expires_at: '2030-01-02T00:00:00.000Z',
      label_filters: [SECRET, 'INBOX'],
      client_id: SECRET,
      client_secret: SECRET,
      access_token: SECRET,
      refresh_token: SECRET,
      some_future_field: SECRET,
      nested: { refresh_token: SECRET },
    });

    expect(format('%o', projected)).not.toContain(SECRET);
    expect(projected).toEqual({
      projectId: 'log-project',
      pubsubTopicName: 'log-topic',
      pubsubSubscriptionName: 'log-subscription',
      historyId: '42',
      watchExpiration: '2030-01-01T00:00:00.000Z',
      tokenExpiresAt: '2030-01-02T00:00:00.000Z',
      labelFilterCount: 2,
      hasClientId: true,
      hasClientSecret: true,
      hasAccessToken: true,
      hasRefreshToken: true,
    });
  });

  it('omits metadata that is not a string, number or date', () => {
    const projected = describeProviderConfigForLog({
      project_id: { token: SECRET },
      history_id: [SECRET],
      watch_expiration: new Date('nope'),
    });

    expect(format('%o', projected)).not.toContain(SECRET);
    expect(projected.projectId).toBeUndefined();
    expect(projected.historyId).toBeUndefined();
    expect(projected.watchExpiration).toBeUndefined();
  });

  it.each([null, undefined, 'text', 7, []])('does not throw on %o', (input) => {
    expect(describeProviderConfigForLog(input)).toMatchObject({ labelFilterCount: 0, hasRefreshToken: false });
  });
});

describe('T7: describeErrorForLog', () => {
  it('takes only named fields from an HTTP client error', () => {
    const error = Object.assign(new Error('Request failed'), {
      code: 'ERR_BAD_REQUEST',
      config: { headers: { Authorization: `Bearer ${SECRET}` }, data: `refresh_token=${SECRET}` },
      request: { _header: SECRET },
      cause: new Error(SECRET),
      response: {
        status: 401,
        headers: { 'request-id': 'req-1', 'set-cookie': SECRET },
        data: { error: 'invalid_client', error_description: SECRET },
        config: { data: SECRET },
      },
    });

    const projected = describeErrorForLog(error);

    expect(format('%o', projected)).not.toContain(SECRET);
    expect(projected).toMatchObject({
      name: 'Error',
      message: 'Request failed',
      status: 401,
      code: 'ERR_BAD_REQUEST',
      oauthError: 'invalid_client',
      requestId: 'req-1',
    });
    expect(projected.stack).toContain('Request failed');
  });

  it('reads Headers instances and sanitized top-level metadata', () => {
    expect(
      describeErrorForLog({ message: 'a', response: { headers: new Headers({ 'request-id': 'req-2' }) } }).requestId,
    ).toBe('req-2');
    expect(
      describeErrorForLog({ message: 'b', status: 400, requestId: 'req-3', responseBody: { error: 'invalid_grant' } }),
    ).toMatchObject({ status: 400, requestId: 'req-3', oauthError: 'invalid_grant' });
  });

  it('drops an OAuth error value that is not a plain code', () => {
    expect(
      describeErrorForLog({ message: 'x', response: { data: { error: `Bad ${SECRET}` } } }).oauthError,
    ).toBeUndefined();
  });

  it('does not throw on odd inputs', () => {
    const hostile = {
      get message(): string {
        throw new Error('getter');
      },
    };
    expect(describeErrorForLog(null).message).toBe('null');
    expect(describeErrorForLog(undefined).message).toBe('undefined');
    expect(describeErrorForLog('plain text').message).toBe('plain text');
    expect(describeErrorForLog({ refresh_token: SECRET }).message).not.toContain(SECRET);
    expect(() => describeErrorForLog(hostile)).not.toThrow();
    expect(() => describeErrorForLog(Object.create(null))).not.toThrow();
  });
});
