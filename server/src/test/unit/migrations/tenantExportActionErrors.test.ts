import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';
import { migrationDisplayErrorMessage, migrationErrorMessage } from '@/components/settings/migrations/migrationUi';

// Real dictionaries and no English fallback: unknown errors must resolve the
// action's translated fallback, including when a retained error changes locale.
describe.each(['af', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'])('export action errors in %s (T100)', language => {
  it('uses translated fallbacks for unrecognized failures in every action', async () => {
    const settings = JSON.parse(readFileSync(`public/locales/${language}/msp/settings.json`, 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: language, fallbackLng: false, resources: { [language]: { translation: settings } } });
    for (const action of ['load', 'estimate', 'start', 'cancel']) {
      const key = `importExport.export.errors.${action}`;
      const retained = { error: new Error('Failed to fetch'), key, defaultValue: 'unused English fallback' };
      expect(migrationDisplayErrorMessage(retained, i18n.t.bind(i18n))).toBe(settings.importExport.export.errors[action]);
      retained.error = new Error('provider database diagnostic with secret');
      expect(migrationDisplayErrorMessage(retained, i18n.t.bind(i18n))).toBe(settings.importExport.export.errors[action]);
    }
    const failure = { error: new Error('Export not found'), key: 'importExport.export.errors.load', defaultValue: 'unused' };
    expect(migrationDisplayErrorMessage(failure, i18n.t.bind(i18n))).toBe(settings.importExport.export.errors.notFound);
    failure.error = new Error('An export that is completed cannot be cancelled.');
    expect(migrationDisplayErrorMessage(failure, i18n.t.bind(i18n))).toBe(i18n.t('importExport.export.errors.cancelState', { state: i18n.t('importExport.export.states.completed') }));
  });
});

it('retains ordinary import error behavior and masked-server support references', () => {
  const translate = (_key: string, options?: Record<string, unknown>) => String(options?.defaultValue).replace('{{reference}}', String(options?.reference));
  const error = new Error('Specific import diagnostic');
  expect(migrationErrorMessage(error, 'Fallback', translate)).toBe(error.message);
  const masked = Object.assign(new Error('An error occurred in the Server Components render'), { digest: 'request-reference' });
  const message = migrationDisplayErrorMessage({ error: masked, key: 'importExport.export.errors.start', defaultValue: 'Localized action failure.' }, translate);
  expect(message).toContain('Localized action failure.');
  expect(message).toContain('request-reference');
  expect(message).not.toContain(masked.message);
});
