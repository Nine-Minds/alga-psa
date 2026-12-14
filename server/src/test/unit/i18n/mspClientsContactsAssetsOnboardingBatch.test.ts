import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getNamespacesForRoute } from '@alga-psa/core/i18n/config';
import { pseudoPattern } from '../../../../../tools/i18n/lib/pseudo-locale.mjs';

const repoRoot = path.resolve(__dirname, '../../../../..');
const productionLocales = ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt'] as const;
const pseudoLocales = ['xx', 'yy'] as const;
const batchNamespaces = ['clients', 'contacts', 'assets', 'onboarding'] as const;

type BatchNamespace = (typeof batchNamespaces)[number];

const readRepoFile = (relativePath: string): string =>
  fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

const readJson = (relativePath: string): Record<string, unknown> =>
  JSON.parse(readRepoFile(relativePath));

const readLocaleJson = (locale: string, namespace: BatchNamespace) =>
  readJson(`server/public/locales/${locale}/msp/${namespace}.json`);

const readLocaleText = (locale: string, namespace: BatchNamespace) =>
  readRepoFile(`server/public/locales/${locale}/msp/${namespace}.json`);

const collectLeafEntries = (value: unknown, prefix = ''): Map<string, string> => {
  const entries = new Map<string, string>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return entries;
  }

  for (const [key, child] of Object.entries(value)) {
    const childPath = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      for (const [nestedKey, nestedValue] of collectLeafEntries(child, childPath)) {
        entries.set(nestedKey, nestedValue);
      }
    } else {
      entries.set(childPath, String(child));
    }
  }

  return entries;
};

const getValue = (object: Record<string, unknown>, dottedPath: string): string =>
  dottedPath.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object') {
      return undefined;
    }

    return (current as Record<string, unknown>)[segment];
  }, object) as string;

const extractVariables = (value: string): string[] => {
  const matches = value.match(/\{\{[^}]+\}\}/g);
  return matches ? matches.map((match) => match.trim()) : [];
};

// i18next interpolates by name, so a translation may order placeholders however
// its language reads best. Only the SET of variables has to match English;
// asserting order would reject correct translations.
const extractVariableSet = (value: string): string[] => extractVariables(value).sort();

// CLDR plural suffixes vary per language (e.g. Polish adds _few/_many), so plural
// variants are collapsed to their base key before comparing against English.
const cldrPluralSuffix = /_(zero|one|two|few|many|other)$/;

const normalizePluralKeys = (keys: Iterable<string>): string[] => {
  const normalized = new Set<string>();
  for (const key of keys) {
    normalized.add(key.replace(cldrPluralSuffix, '_[plural]'));
  }
  return [...normalized].sort();
};

const assertLocaleBundleMatchesEnglish = (namespace: BatchNamespace) => {
  const englishLeaves = collectLeafEntries(readLocaleJson('en', namespace));
  const englishKeys = [...englishLeaves.keys()].sort();
  const englishPluralKeys = normalizePluralKeys(englishLeaves.keys());

  for (const locale of productionLocales) {
    const localeLeaves = collectLeafEntries(readLocaleJson(locale, namespace));
    expect(normalizePluralKeys(localeLeaves.keys())).toEqual(englishPluralKeys);

    if (locale !== 'en') {
      for (const [key, englishValue] of englishLeaves) {
        if (!localeLeaves.has(key)) {
          // The locale uses a different CLDR plural form set; structural coverage is
          // already asserted via the normalized key comparison above.
          continue;
        }
        expect(extractVariableSet(localeLeaves.get(key) ?? '')).toEqual(
          extractVariableSet(englishValue),
        );
      }
    }
  }

  for (const locale of pseudoLocales) {
    // Pseudo-locales are generated directly from English, so keys must match exactly.
    const pseudoLeaves = collectLeafEntries(readLocaleJson(locale, namespace));
    expect([...pseudoLeaves.keys()].sort()).toEqual(englishKeys);
  }
};

describe('MSP clients/contacts/assets/onboarding locale batch', () => {
  it('T004: xx pseudo-locale resolves representative client surfaces to 11111', () => {
    const xx = readLocaleJson('xx', 'clients');

    expect(getValue(xx, 'clientsPage.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'clientDetails.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'quickAddClient.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'clientsImportDialog.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'billingConfiguration.general')).toMatch(pseudoPattern('xx'));
  });

  it('T010: contact locale files stay structurally aligned with English and preserve interpolation variables', () => {
    assertLocaleBundleMatchesEnglish('contacts');
  });

  it('T012: Italian contacts locale stays clear of dropped-accent patterns', () => {
    const italian = readLocaleText('it', 'contacts');
    expect(italian).not.toMatch(
      /\b(puo|gia|verra|funzionalita|perche|cosi|piu)\b| e necessario| e possibile| e richiesto| e richiesta| e configurato| e configurata/,
    );
    expect(italian).toMatch(/Sì| è |più|funzionalità/);
  });

  it('T013: xx pseudo-locale resolves representative contact surfaces to 11111', () => {
    const xx = readLocaleJson('xx', 'contacts');

    expect(getValue(xx, 'contactsPage.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'contactDetails.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'quickAddContact.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'contactPhoneNumbersEditor.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'contactPortalTab.title')).toMatch(pseudoPattern('xx'));
  });

  it('T020: asset locale files stay structurally aligned with English and preserve interpolation variables', () => {
    assertLocaleBundleMatchesEnglish('assets');
  });

  it('T022: Italian assets locale stays clear of dropped-accent patterns', () => {
    const italian = readLocaleText('it', 'assets');
    expect(italian).not.toMatch(
      /\b(puo|gia|verra|funzionalita|perche|cosi|piu)\b| e necessario| e possibile| e richiesto| e richiesta| e configurato| e configurata/,
    );
    expect(italian).toMatch(/Sì| è |più|funzionalità/);
  });

  it('T023: xx pseudo-locale resolves representative asset dashboard, drawer, tab, and panel surfaces to 11111', () => {
    const xx = readLocaleJson('xx', 'assets');

    expect(getValue(xx, 'assetDashboardClient.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'assetForm.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'assetDetailDrawer.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'maintenanceSchedulesTab.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'assetInfoPanel.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'assetNotesPanel.title')).toMatch(pseudoPattern('xx'));
  });

  it('T030: onboarding locale files stay structurally aligned with English and preserve interpolation variables', () => {
    assertLocaleBundleMatchesEnglish('onboarding');
  });

  it('T032: Italian onboarding locale stays clear of dropped-accent patterns', () => {
    const italian = readLocaleText('it', 'onboarding');
    expect(italian).not.toMatch(
      /\b(puo|gia|verra|funzionalita|perche|cosi|piu)\b| e necessario| e possibile| e richiesto| e richiesta| e configurato| e configurata/,
    );
    expect(italian).toMatch(/Sì| è |più|funzionalità|verrà/);
  });

  it('T033: xx pseudo-locale resolves representative onboarding wizard surfaces to 11111', () => {
    const xx = readLocaleJson('xx', 'onboarding');

    expect(getValue(xx, 'onboardingWizard.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'clientInfoStep.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'teamMembersStep.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'addClientStep.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'clientContactStep.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'billingSetupStep.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(xx, 'ticketingConfigStep.title')).toMatch(pseudoPattern('xx'));
  });

  it('T034: onboarding namespace keys do not collide with msp/dashboard onboarding keys', () => {
    const dashboardKeys = new Set(
      collectLeafEntries(readJson('server/public/locales/en/msp/dashboard.json')).keys(),
    );
    const onboardingKeys = [...collectLeafEntries(readLocaleJson('en', 'onboarding')).keys()];

    expect(onboardingKeys.filter((key) => dashboardKeys.has(key))).toEqual([]);
  });

  it('T040: resolves feature namespaces for MSP routes', () => {
    // These routes can also open ticket details (including the shared SLA
    // badge and time-entry launcher), so they carry those namespaces too.
    const clientNamespaces = ['common', 'msp/core', 'msp/clients', 'msp/licensing', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/billing', 'features/documents'];
    expect(getNamespacesForRoute('/msp/clients')).toEqual(['common', 'msp/core', 'msp/clients']);
    expect(getNamespacesForRoute('/msp/clients/client-1')).toEqual(clientNamespaces);
    expect(getNamespacesForRoute('/msp/contacts')).toEqual(['common', 'msp/core', 'msp/contacts', 'msp/clients']);
    expect(getNamespacesForRoute('/msp/contacts/contact-1')).toEqual(['common', 'msp/core', 'msp/contacts', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents']);
    expect(getNamespacesForRoute('/msp/interactions')).toEqual(['common', 'msp/core', 'msp/clients', 'msp/integrations', 'msp/time-entry', 'msp/schedule']);
    expect(getNamespacesForRoute('/msp/assets')).toEqual(['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents']);
    expect(getNamespacesForRoute('/msp/assets/maintenance')).toEqual(['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents']);
    expect(getNamespacesForRoute('/msp/onboarding')).toEqual(['common', 'msp/core', 'msp/onboarding']);
  });

  it('T042: pseudo-locale files for all four namespaces mirror English key structure and keep representative fills', () => {
    for (const namespace of batchNamespaces) {
      const englishKeys = [
        ...collectLeafEntries(readLocaleJson('en', namespace)).keys(),
      ].sort();

      for (const locale of pseudoLocales) {
        const localeLeaves = collectLeafEntries(readLocaleJson(locale, namespace));
        expect([...localeLeaves.keys()].sort()).toEqual(englishKeys);
      }
    }

    expect(getValue(readLocaleJson('xx', 'clients'), 'clientsPage.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(readLocaleJson('yy', 'contacts'), 'contactsPage.title')).toMatch(pseudoPattern('yy'));
    expect(getValue(readLocaleJson('xx', 'assets'), 'assetDashboardClient.title')).toMatch(pseudoPattern('xx'));
    expect(getValue(readLocaleJson('yy', 'onboarding'), 'onboardingWizard.title')).toMatch(pseudoPattern('yy'));
  });

  it('T044: representative surfaces use the right namespaces and keep English fallbacks', () => {
    const representativeFiles = [
      ['packages/clients/src/components/clients/Clients.tsx', "useTranslation('msp/clients')"],
      ['packages/assets/src/components/AssetDashboardClient.tsx', "useTranslation('msp/assets')"],
      ['packages/onboarding/src/components/OnboardingWizard.tsx', "useTranslation('msp/onboarding')"],
    ] as const;

    for (const [file, namespaceCall] of representativeFiles) {
      const source = readRepoFile(file);
      expect(source).toContain(namespaceCall);
      expect(source).toContain('defaultValue:');
    }
  });

  it('T045: German copy stays within reasonable length thresholds for overflow-sensitive surfaces', () => {
    const germanClients = readLocaleJson('de', 'clients');
    const germanContacts = readLocaleJson('de', 'contacts');
    const germanAssets = readLocaleJson('de', 'assets');
    const germanOnboarding = readLocaleJson('de', 'onboarding');

    const lengthChecks: Array<[Record<string, unknown>, string, number]> = [
      [germanClients, 'quickAddClient.clientType', 20],
      [germanClients, 'clientDetails.clientLocations', 24],
      [germanClients, 'billingConfiguration.contractLineOverlaps', 40],
      [germanContacts, 'contactPhoneNumbersEditor.fields.customTypeSearchPlaceholder', 64],
      [germanContacts, 'contactPortalTab.history.description', 64],
      [germanAssets, 'assetDashboardClient.metrics.automationReady.title', 36],
      [germanAssets, 'assetDetailDrawer.tabs.configuration', 20],
      [germanOnboarding, 'onboardingWizard.steps.ticketing', 20],
      [germanOnboarding, 'billingSetupStep.serviceTypes.import.actions.importSelected', 40],
      [germanOnboarding, 'ticketingConfigStep.statuses.fields.board.placeholder', 24],
    ];

    for (const [source, key, maxLength] of lengthChecks) {
      expect(getValue(source, key).length).toBeLessThanOrEqual(maxLength);
    }
  });

  it('onboarding address copy: every locale carries the description and prefill keys', () => {
    const english = readLocaleJson('en', 'onboarding');
    const englishDescription = getValue(english, 'clientInfoStep.address.description');
    expect(englishDescription).toBe('This address appears on your invoices and quotes.');

    for (const locale of [...productionLocales, ...pseudoLocales]) {
      const bundle = readLocaleJson(locale, 'onboarding');
      const description = getValue(bundle, 'clientInfoStep.address.description');
      const prefill = getValue(bundle, 'clientInfoStep.address.prefilledFromBilling');
      expect(typeof description, `${locale} description`).toBe('string');
      expect(typeof prefill, `${locale} prefilledFromBilling`).toBe('string');
      expect(prefill.length, `${locale} prefilledFromBilling`).toBeGreaterThan(0);
      // The neutral description no longer claims a prefill.
      expect(description).not.toMatch(/Prefilled|Préremplie|Vorausgefüllt/i);
    }
  });
});
