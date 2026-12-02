import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { LOCALE_CONFIG } from '@alga-psa/core/lib/i18n/config';
import {
  BucketUsageError,
  bucketUsageErrorMessage,
  bucketUsageErrorMessageKey,
} from '@alga-psa/shared/billingClients/bucketUsageErrors';

const mocks = vi.hoisted(() => ({
  getServerTranslation: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: mocks.getServerTranslation,
}));

const { localizeActionError } = await import('./localizeActionError');

/** Stands in for i18next: echoes the namespace it was asked for and interpolates. */
function translatorFor(namespace: string) {
  return (key: string, options?: Record<string, unknown>) => {
    const params = { ...(options ?? {}) };
    delete params.defaultValue;
    const suffix = Object.keys(params).length ? ` ${JSON.stringify(params)}` : '';
    return `[${namespace}] ${key}${suffix}`;
  };
}

beforeEach(() => {
  mocks.getServerTranslation.mockReset();
  mocks.getServerTranslation.mockImplementation(async (_locale: unknown, namespace: string) => ({
    t: translatorFor(namespace),
  }));
});

describe('localizeActionError', () => {
  it.each(LOCALE_CONFIG.supportedLocales)('localizes bucket history conflicts with real %s resources', async (locale) => {
    const { createInstance } = await import('i18next');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const resource = JSON.parse(fs.readFileSync(
      path.resolve(__dirname, '../../../../server/public/locales', locale, 'msp/billing.json'), 'utf8',
    ));
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { 'msp/billing': resource } } });
    mocks.getServerTranslation.mockImplementation(async (_locale: unknown, ns: string) => ({
      t: i18n.getFixedT(locale, ns),
    }));
    const error = new BucketUsageError('BUCKET_USAGE_PERIOD_CONFLICT', 'private bucket details');
    const localized = await localizeActionError(actionError(
      bucketUsageErrorMessage(error), bucketUsageErrorMessageKey(error),
    ));

    expect(resource.errors.usage.bucketPeriodConflict).toEqual(expect.any(String));
    expect(resource.errors.usage.bucketPeriodConflict.length).toBeGreaterThan(0);
    expect(localized.actionError).toBe(resource.errors.usage.bucketPeriodConflict);
    expect(localized.messageKey).toBe('msp/billing:errors.usage.bucketPeriodConflict');
    if (locale !== 'en') expect(localized.actionError).not.toBe(bucketUsageErrorMessage(error));
    expect(await localizeActionError(localized)).toEqual(localized);
  });

  it('leaves a key-less action error untouched', async () => {
    const payload = actionError('A client with this name already exists') as unknown;

    await expect(localizeActionError(payload)).resolves.toBe(payload);
    expect(mocks.getServerTranslation).not.toHaveBeenCalled();
  });

  it('leaves non-error results untouched', async () => {
    const result = { clients: [{ id: '1' }] };

    await expect(localizeActionError(result)).resolves.toBe(result);
    expect(mocks.getServerTranslation).not.toHaveBeenCalled();
  });

  it('translates a keyed action error and keeps the key', async () => {
    const payload = actionError(
      'A client with this name already exists',
      'msp/clients:errors.duplicateName',
      { name: 'Hotels.com' },
    ) as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(mocks.getServerTranslation).toHaveBeenCalledWith(undefined, 'msp/clients');
    expect(localized.actionError).toBe('[msp/clients] errors.duplicateName {"name":"Hotels.com"}');
    expect(localized.messageKey).toBe('msp/clients:errors.duplicateName');
    expect(localized.messageParams).toEqual({ name: 'Hotels.com' });
  });

  it('translates a nested translation param and leaves literal params alone', async () => {
    // A param may be a `{ messageKey, defaultValue }` label (an enum whose stored
    // token must not leak). Literals in the same bag are interpolated as they are.
    const payload = actionError(
      'A quarterly line cannot bill on a monthly schedule',
      'msp/contract-lines:errors.line.clientCadenceFrequencyNotAllowed',
      {
        count: 2,
        cycle: { messageKey: 'features/billing:enums.billingFrequency.monthly', defaultValue: 'monthly' },
      },
    ) as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(mocks.getServerTranslation).toHaveBeenCalledWith(undefined, 'features/billing');
    expect(localized.actionError).toBe(
      '[msp/contract-lines] errors.line.clientCadenceFrequencyNotAllowed'
        + ' {"count":2,"cycle":"[features/billing] enums.billingFrequency.monthly"}',
    );
    // The resolved scalars replace the nested shape: a screen that re-translates
    // this payload interpolates them, and a nested object would render as
    // "[object Object]" there.
    expect(localized.messageParams).toEqual({
      count: 2,
      cycle: '[features/billing] enums.billingFrequency.monthly',
    });
  });

  it('hands the browser scalars a re-translating screen can interpolate', async () => {
    // ContractLines re-runs `t(messageKey, { ...messageParams })` on the returned
    // payload. Every value it gets must be interpolable on its own.
    const payload = actionError(
      'A quarterly line cannot bill on a monthly schedule',
      'msp/contract-lines:errors.line.clientCadenceFrequencyNotAllowed',
      {
        frequency: { messageKey: 'features/billing:enums.billingFrequency.quarterly', defaultValue: 'quarterly' },
        cycle: { messageKey: 'features/billing:enums.billingFrequency.monthly', defaultValue: 'monthly' },
      },
    ) as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    for (const value of Object.values(localized.messageParams as Record<string, unknown>)) {
      expect(typeof value === 'string' || typeof value === 'number').toBe(true);
    }
    expect(JSON.stringify(localized.messageParams)).not.toContain('messageKey');
  });

  it('translates a keyed permission error', async () => {
    const payload = permissionError(
      'Permission denied: Cannot view tickets',
      'msp/tickets:errors.readDenied',
    ) as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(mocks.getServerTranslation).toHaveBeenCalledWith(undefined, 'msp/tickets');
    expect(localized.permissionError).toBe('[msp/tickets] errors.readDenied');
  });

  it('leaves a key-less { success: false, error } result untouched', async () => {
    const payload = { success: false, error: 'Current password is incorrect' } as unknown;

    await expect(localizeActionError(payload)).resolves.toBe(payload);
    expect(mocks.getServerTranslation).not.toHaveBeenCalled();
  });

  it('translates a keyed { success: false, error } result and keeps its other fields', async () => {
    const payload = {
      success: false,
      error: 'Current password is incorrect',
      errorCode: 'CURRENT_PASSWORD_INCORRECT',
      messageKey: 'common:errors.password.currentIncorrect',
    } as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(mocks.getServerTranslation).toHaveBeenCalledWith(undefined, 'common');
    expect(localized.error).toBe('[common] errors.password.currentIncorrect');
    expect(localized.success).toBe(false);
    expect(localized.errorCode).toBe('CURRENT_PASSWORD_INCORRECT');
    expect(localized.messageKey).toBe('common:errors.password.currentIncorrect');
  });

  it('leaves a successful result carrying an error field untouched', async () => {
    // `success` must be literally false; a partial-success payload that reports a
    // non-fatal `error` alongside its data is not this channel.
    const payload = {
      success: true,
      error: 'One row was skipped',
      messageKey: 'common:errors.password.currentIncorrect',
    } as unknown;

    await expect(localizeActionError(payload)).resolves.toBe(payload);
    expect(mocks.getServerTranslation).not.toHaveBeenCalled();
  });

  it('defaults to the common namespace when the key carries none', async () => {
    const payload = actionError('Not authenticated', 'errors.auth.notAuthenticated') as unknown;

    await localizeActionError(payload);

    expect(mocks.getServerTranslation).toHaveBeenCalledWith(undefined, 'common');
  });

  it('is idempotent for a wrapped action calling another wrapped action', async () => {
    const payload = actionError('Ticket not found', 'msp/tickets:errors.notFound') as unknown;

    const once = await localizeActionError(payload);
    const twice = await localizeActionError(once);

    expect((twice as Record<string, unknown>).actionError).toBe(
      (once as Record<string, unknown>).actionError,
    );
  });

  it('degrades to English when there is no request scope (worker / pg-boss)', async () => {
    // getServerLocale reads cookies(); outside a request Next throws rather than
    // returning a default, and a background job must not fail on a missing locale.
    mocks.getServerTranslation.mockRejectedValue(
      new Error('`cookies` was called outside a request scope.'),
    );

    const payload = actionError('Ticket not found', 'msp/tickets:errors.notFound') as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(localized.actionError).toBe('Ticket not found');
    expect(localized.messageKey).toBe('msp/tickets:errors.notFound');
  });

  it('falls back to the English message when the key is missing from the pack', async () => {
    mocks.getServerTranslation.mockResolvedValue({ t: () => '' });

    const payload = actionError('Ticket not found', 'msp/tickets:errors.notFound') as unknown;

    const localized = (await localizeActionError(payload)) as Record<string, unknown>;

    expect(localized.actionError).toBe('Ticket not found');
  });
});

it('translates cadence interpolation with real German resources and stays idempotent', async () => {
  const { createInstance } = await import('i18next');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const i18n = createInstance();
  const resources = Object.fromEntries(['msp/contract-lines', 'features/billing'].map((ns) => [ns,
    JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../server/public/locales/de', `${ns}.json`), 'utf8')),
  ]));
  await i18n.init({ lng: 'de', resources: { de: resources }, interpolation: { escapeValue: false } });
  mocks.getServerTranslation.mockImplementation(async (_locale: unknown, ns: string) => ({ t: i18n.getFixedT('de', ns) }));
  const { clientCadenceFrequencyErrorTranslation, ClientCadenceFrequencyNotAllowedError } =
    await import('../../../../shared/billingClients/clientCadenceFrequencyRule');
  const error = new ClientCadenceFrequencyNotAllowedError({ authoredFrequency: 'quarterly', clientBillingCycle: 'monthly' });
  const { key, params } = clientCadenceFrequencyErrorTranslation(error);
  const localized = await localizeActionError(actionError(error.message, key, params));
  expect(localized.actionError).toContain('Monatlich');
  expect(localized.actionError).toContain('Vierteljährlich');
  expect(localized.actionError).not.toMatch(/monthly|quarterly/);
  expect(await localizeActionError(localized)).toEqual(localized);

  // What the browser then does with it: ContractLines re-translates the payload
  // with its own i18next instance. The params it is handed must interpolate,
  // not stringify as "[object Object]".
  const browserT = i18n.getFixedT('de', 'msp/contract-lines');
  const reRendered = browserT(key.slice(key.lastIndexOf(':') + 1), {
    ...(localized.messageParams as Record<string, string | number>),
    defaultValue: localized.actionError,
  });
  expect(reRendered).not.toContain('[object Object]');
  expect(reRendered).toBe(localized.actionError);
});
