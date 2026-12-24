import fs from 'node:fs';
import path from 'node:path';
import i18next, { type i18n } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';

const localesDir = path.resolve(__dirname, '../../../../public/locales/en');
const read = (namespace: string) =>
  JSON.parse(fs.readFileSync(path.join(localesDir, `${namespace}.json`), 'utf8'));

const namespaces = [
  'common', 'features/projects', 'features/tickets', 'msp/admin', 'msp/assets', 'msp/keyboard-shortcuts',
  'msp/licensing', 'msp/onboarding', 'msp/schedule', 'msp/settings',
];

let english: i18n;

beforeAll(async () => {
  english = i18next.createInstance();
  await english.init({
    lng: 'en',
    ns: namespaces,
    resources: { en: Object.fromEntries(namespaces.map((ns) => [ns, read(ns)])) },
    interpolation: { escapeValue: false },
  });
});

describe('counts read correctly in English', () => {
  it.each([
    ['features/tickets', 'details.checklistProgress', { done: 0 },
      '0 of 1 required checklist item done', '0 of 3 required checklist items done'],
    ['features/projects', 'templates.wizard.review.itemCount', {}, '1 item', '3 items'],
    ['common', 'pickers.teamMembersAndLead', { lead: 'Dana' }, '1 member · Lead: Dana', '3 members · Lead: Dana'],
    ['common', 'credits.expiringBetween', { start: '2026-01-01', end: '2026-01-31' },
      '1 credit will expire between 2026-01-01 and 2026-01-31',
      '3 credits will expire between 2026-01-01 and 2026-01-31'],
  ])('%s %s', (ns, key, values, one, three) => {
    expect(english.t(key, { ns, ...values, count: 1 })).toBe(one);
    expect(english.t(key, { ns, ...values, count: 3 })).toBe(three);
  });
});

// These screens build the key from a stored value, so the key checkers cannot
// see it, and a missing key shows the English fallback in every language.
describe('keys built from a stored value have a text to translate', () => {
  it.each([
    ['features/projects', 'comments.audiences', ['requester', 'shared_it', 'organization_private']],
    ['msp/schedule', 'calendar.toolbar.views', ['month', 'week', 'day', 'agenda', 'work_week']],
    ['msp/settings', 'notifications.emailTemplatesUi.languages', ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt', 'sv', 'af']],
    ['msp/admin', 'email.senderIdentities.status', ['unverified', 'verified', 'failed']],
    ['msp/assets', 'assetCommandPalette.assetTypes', ['workstation', 'server', 'network_device', 'mobile_device', 'printer', 'unknown']],
    ['msp/keyboard-shortcuts', 'profiles', ['default', 'vim', 'emacs']],
    ['msp/licensing', 'coManaged.delegation.fields',
      ['board_name', 'description', 'enable_live_ticket_timer', 'first_name', 'last_name', 'timezone']],
    ['msp/licensing', 'coManaged.policy.layers', ['lifecycle', 'staff', 'grant', 'home']],
    ['msp/licensing', 'coManaged.policy.reasons', ['relationship_not_active', 'workspace_unavailable', 'no_staff_assignment',
      'no_customer_grant', 'grant_dormant_escalation_only', 'home_permission_denied']],
    ['msp/onboarding', 'clientInfoStep.validation.email',
      ['required', 'spacesOnly', 'noEmoji', 'invalid', 'permanentBusiness', 'business', 'domain']],
  ])('%s %s', (ns, prefix, values) => {
    expect(values.filter((value) => !english.exists(`${prefix}.${value}`, { ns }))).toEqual([]);
  });
});
