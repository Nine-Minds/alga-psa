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
    ['packages/assets/src/components/RemoteAccessButton.tsx', "action1: ['splashtop']"],
    ['server/src/lib/inboundWebhooks/reservedIntegrationTypes.ts', "'action1',"],
    ['shared/rmm/alerts/ticketCreator.ts', "action1: 'Action1',"],
    ['packages/integrations/src/components/settings/integrations/RmmDeviceSyncSettings.tsx', "'action1'"],
    ['packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts', "'action1'"],
    ['packages/integrations/src/actions/integrations/assetRmmActions.ts', "provider !== 'action1'"],
  ])('%s carries the Action1 entry', (source, needle) => {
    expect(read(source)).toContain(needle);
  });
  it('registers no alert fetcher: Action1 exposes no alerts API', () => {
    const handlers = read('packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts');
    expect(handlers).not.toContain('action1/alerts');
    expect(handlers).not.toMatch(/RMM_ALERT_POLLING_PROVIDERS = \[[^\]]*action1/);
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

  it.each(locales)('%s defines every English Action1 key', locale => {
    expect(leaves(block(locale)).sort()).toEqual(leaves(block('en')).sort());
  });
  it('documents the integration for operators', () => {
    const docs = read('docs/integrations/action1.md');
    for (const heading of ['## Setup', '### Recommended Action1 role', '## Runtime boundary', '## Rate limiting', '## Verified versus assumed']) {
      expect(docs).toContain(heading);
    }
  });
});
