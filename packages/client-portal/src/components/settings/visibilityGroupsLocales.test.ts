import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const localeRoot = path.resolve(__dirname, '../../../../../server/public/locales');
const translated = ['af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'];
const pseudo = ['xx', 'yy'];

function readGroup(locale: string, file: string, namespace: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(localeRoot, locale, file), 'utf8'))[namespace].visibilityGroups;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map(match => match[1]).sort();
}

describe.each([
  ['client-portal.json', 'clientSettings'],
  ['msp/contacts.json', 'portal'],
])('%s visibility groups', (file, namespace) => {
  const english = readGroup('en', file, namespace);
  const controls = [
    'noGroup', 'noGroupContactHelp', 'noGroupAdminHelp', 'assignmentHelp', 'scopeSummary',
    'serviceRequestScopeLabel', 'serviceRequestScopeClient', 'serviceRequestScopeContact', 'serviceRequestScopeGroup',
    'serviceRequestScopeClientDescription', 'serviceRequestScopeContactDescription', 'serviceRequestScopeGroupDescription',
    'serviceRequestSummaryClient', 'serviceRequestSummaryContact', 'scopeSummaryGroup',
    ...(namespace === 'clientSettings' ? ['assignmentsDescription'] : ['assignmentLabel', 'assignmentPlaceholder']),
  ];

  it('explains the ungrouped rule and distinguishes company access', () => {
    expect(english.noGroup).toBe('No visibility group');
    expect(english.noGroupContactHelp).toContain('direct and indirect reports');
    expect(english.noGroupAdminHelp).toContain('entire company');
    expect(english.serviceRequestScopeClient).toBe('Entire company');
    expect(placeholders(english.scopeSummary)).toEqual(['devices', 'projects', 'serviceRequests', 'tickets']);
  });

  it.each([...translated, ...pseudo])('preserves all keys and placeholders in %s', locale => {
    const group = readGroup(locale, file, namespace);
    expect(Object.keys(group).sort()).toEqual(Object.keys(english).sort());
    for (const key of Object.keys(english)) {
      expect(placeholders(group[key]), key).toEqual(placeholders(english[key]));
    }
    for (const key of controls) {
      expect(group[key]?.trim(), key).toBeTruthy();
      expect(group[key], key).not.toBe(english[key]);
      if (pseudo.includes(locale)) expect(group[key], key).toMatch(/^[⟦〖]/);
    }
  });
});


it('has matching MSP scope keys in every locale', () => {
  const keys = ['scopeLabel', 'scopeClient', 'scopeContact', 'scopeClientDescription', 'scopeContactDescription'];
  for (const locale of ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'xx', 'yy']) {
    const data = JSON.parse(fs.readFileSync(path.join(localeRoot, locale, 'msp/clients.json'), 'utf8'));
    for (const key of keys) expect(data.clientDetails.contactGroups[key], `${locale}: ${key}`).toEqual(expect.any(String));
  }
});
