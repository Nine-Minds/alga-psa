import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every Action1 registration point is a hand-maintained list (see the
 * rmm-provider-registration pattern). This reads the sources rather than
 * importing them, so a miss shows up as a named gap instead of a provider that
 * silently never renders, never schedules, or never resolves in CE.
 */
const repoRoot = path.resolve(__dirname, '../../../../../../..');
const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

describe('Action1 CE stubs', () => {
  it.each([
    ['packages/ee/src/lib/integrations/action1/assetDeviceActions.ts', 'action1AssetDeviceActions'],
    ['packages/ee/src/lib/integrations/action1/deviceSyncStrategy.ts', 'action1DeviceSyncStrategy'],
    ['packages/ee/src/lib/integrations/action1/alerts/reconciliationFetcher.ts', 'action1AlertFetcher'],
  ])('%s exports %s as undefined', (stub, name) => {
    expect(read(stub)).toContain(`export const ${name} = undefined;`);
  });
  it('the settings component stub renders the Enterprise notice instead of the real panel', () => {
    const stub = read('packages/ee/src/components/settings/integrations/Action1IntegrationSettings.tsx');
    expect(stub).toContain('export default function Action1IntegrationSettings');
    expect(stub).toContain("t('integrations.proFeature.title')");
  });
  it.each([
    ['packages/integrations/src/lib/rmm/assetDeviceActions.ts', '@enterprise/lib/integrations/action1/assetDeviceActions'],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', '@enterprise/lib/integrations/action1/deviceSyncStrategy'],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', '@enterprise/lib/integrations/action1/alerts/reconciliationFetcher'],
    ['packages/integrations/src/components/settings/integrations/RmmIntegrationsSetup.tsx', '@enterprise/components/settings/integrations/Action1IntegrationSettings'],
  ])('%s imports %s, which the stub above answers in CE', (source, specifier) => {
    expect(read(source)).toContain(specifier);
  });
});

describe('Action1 provider lists', () => {
  it('registers the tile icon, dynamic import and settings component', () => {
    const setup = read('packages/integrations/src/components/settings/integrations/RmmIntegrationsSetup.tsx');
    expect(setup).toMatch(/action1: \{ className: .+label: 'A1' \}/);
    expect(setup).toContain('const Action1IntegrationSettings = dynamic(');
    expect(setup).toContain('action1: Action1IntegrationSettings,');
  });
  it.each([
    ['packages/types/src/interfaces/asset.interfaces.ts', "| 'action1'"],
    ['server/src/interfaces/asset.interfaces.tsx', "| 'action1'"],
    ['ee/server/src/interfaces/rmm.interfaces.ts', "| 'action1'"],
    ['packages/assets/src/lib/rmmProviderDisplay.ts', "case 'action1':"],
    ['packages/assets/src/actions/inboundActions.ts', "'action1',"],
    // Remote-connection types come from the adapter; the shared registry carries the per-provider display hint.
    ['packages/types/src/lib/connectionTypes.ts', "action1: ['splashtop']"],
    ['server/src/lib/inboundWebhooks/reservedIntegrationTypes.ts', "'action1',"],
    ['shared/rmm/alerts/ticketCreator.ts', "action1: 'Action1',"],
    ['packages/integrations/src/components/settings/integrations/RmmDeviceSyncSettings.tsx', "'action1'"],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', "'action1'"],
    ['packages/integrations/src/actions/integrations/assetRmmActions.ts', "provider !== 'action1'"],
  ])('%s carries the Action1 entry', (source, needle) => {
    expect(read(source)).toContain(needle);
  });
  /**
   * Action1 exposes no alerts API, so the four conditions are derived by
   * polling the endpoint listing — the fetcher is registered exactly like
   * UniFi's, which is the other observation-derived provider.
   */
  it('registers the condition-alert fetcher and the polling provider entry', () => {
    const handlers = read('packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts');
    expect(handlers).toContain("registerRmmAlertFetcher('action1', mod.action1AlertFetcher)");
    expect(handlers).toMatch(/RMM_ALERT_POLLING_PROVIDERS = \[[^\]]*'action1'/);
  });
  /**
   * No outbound adapter resolves for Action1 (resolveAdapter in
   * rmmAlertTicketClosedSubscriber knows ninjaone, levelio and datto only), so
   * the rule editor must hide the reset-on-close switch and store it false
   * instead of offering a control that resets nothing.
   */
  it('lists Action1 among the providers with no outbound alert reset', () => {
    const editor = read('packages/integrations/src/components/settings/integrations/RmmAlertAutomationSettings.tsx');
    expect(editor).toMatch(/PROVIDERS_WITHOUT_ALERT_RESET = new Set\(\[[^\]]*"action1"/);
    expect(editor).toContain('hideResetOnClose={PROVIDERS_WITHOUT_ALERT_RESET.has(provider)}');
    expect(editor).toContain('if (PROVIDERS_WITHOUT_ALERT_RESET.has(provider)) {');
    const subscriber = read('server/src/lib/eventBus/subscribers/rmmAlertTicketClosedSubscriber.ts');
    expect(subscriber).not.toContain("provider === 'action1'");
  });
  it('flips the registry events capability now that the conditions ship', () => {
    const registry = read('packages/integrations/src/lib/rmm/providerRegistry.ts');
    const entry = registry.slice(registry.indexOf("id: 'action1'"));
    expect(entry.slice(0, entry.indexOf('},\n  {'))).toContain('events: true');
  });
});

describe('Action1 locale keys', () => {
  const locales = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];
  const block = (locale: string) =>
    JSON.parse(read(`server/public/locales/${locale}/msp/integrations.json`)).integrations.rmm.action1 as Record<string, unknown>;
  const leaves = (value: unknown, prefix = ''): string[] =>
    value && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key))
      : [prefix];

  /**
   * Same rule as scripts/validate-translations.cjs: a count key must carry every
   * CLDR category the locale produces for integer counts 0..100 plus 'other', so
   * Polish owes one/few/many/other where English ships one/other. Pseudo-locales
   * follow English.
   */
  const PLURAL_SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'];
  const pluralBase = (key: string) => {
    const index = key.lastIndexOf('_');
    const suffix = index === -1 ? '' : key.slice(index + 1);
    return PLURAL_SUFFIXES.includes(suffix) ? { base: key.slice(0, index), suffix } : null;
  };
  const requiredCategories = (locale: string) => {
    const rules = new Intl.PluralRules(locale === 'xx' || locale === 'yy' ? 'en' : locale);
    const categories = new Set(['other']);
    for (let count = 0; count <= 100; count++) categories.add(rules.select(count));
    return categories;
  };
  const expectedKeys = (locale: string) => {
    const keys = new Set<string>();
    for (const key of leaves(block('en'))) {
      const plural = pluralBase(key);
      if (!plural) {
        keys.add(key);
        continue;
      }
      for (const category of requiredCategories(locale)) keys.add(`${plural.base}_${category}`);
    }
    return [...keys].sort();
  };

  it.each(locales)('%s defines every English Action1 key', locale => {
    expect(leaves(block(locale)).sort()).toEqual(expectedKeys(locale));
  });
  it('documents the integration for operators', () => {
    const docs = read('docs/integrations/action1.md');
    for (const heading of ['## Setup', '### Recommended Action1 role', '## Runtime boundary', '## Rate limiting', '## Verified versus assumed']) {
      expect(docs).toContain(heading);
    }
  });
});
