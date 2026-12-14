import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';

const state = vi.hoisted(() => ({ locale: 'en', denial: '' }));
const localesRoot = path.resolve(__dirname, '../../../../server/public/locales');
const messages = (locale: string) => JSON.parse(readFileSync(path.join(localesRoot, locale, 'projects.json'), 'utf8'));
const locales = readdirSync(localesRoot).filter(locale => readdirSync(path.join(localesRoot, locale)).includes('projects.json'));

vi.mock('@alga-psa/auth', async () => {
  const { localizeActionError } = await import('@alga-psa/auth/lib/localizeActionError');
  return { withAuth: (fn: any) => async (...args: any[]) => localizeActionError(await fn(
    { user_id: 'author', tenant: 'tenant' }, { tenant: 'tenant' }, ...args,
  )) };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const i18n = createInstance();
    await i18n.init({ lng: state.locale, fallbackLng: false, resources: { [state.locale]: { projects: messages(state.locale) } } });
    return { t: i18n.getFixedT(state.locale, namespace) };
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@shared/lib/taskDescriptionUploadSession', () => ({
  associateCopiedTaskDescriptionImages: async () => { throw new Error(state.denial); },
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: any) => fn({}),
  tenantDb: () => ({ table: () => ({ insert: (row: any) => ({ returning: async () => [{
    ...row, template_id: 'template', template_phase_id: 'phase', template_task_id: 'task',
  }] }) }) }),
}));

import { createTemplateFromWizard } from './projectTemplateWizardActions';

describe('template description image permission localization', () => {
  it.each(locales)('translates both sharing denials through the action boundary in %s', async locale => {
    state.locale = locale;
    const expected = messages(locale).errors.permissions.descriptionImages;
    expect(expected).toBeTruthy();
    if (locale !== 'en') expect(expected).not.toBe(messages('en').errors.permissions.descriptionImages);
    for (const denial of ['Permission denied: Cannot share description images', 'Permission denied: Cannot share this description image']) {
      state.denial = denial;
      const result = await createTemplateFromWizard({
        template_name: 'Images', phases: [{ temp_id: 'phase', phase_name: 'Phase', order_number: 0 }],
        tasks: [{ temp_id: 'task', phase_temp_id: 'phase', task_name: 'Screenshot', order_number: 0,
          description: '![Screenshot](/api/documents/view/00000000-0000-4000-8000-000000000001)' }],
      } as any);
      expect(result).toEqual({ permissionError: expected, messageKey: 'projects:errors.permissions.descriptionImages' });
    }
  });
});
