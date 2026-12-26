import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actionsMock = vi.hoisted(() => ({
  createExternalEntityMapping: vi.fn(),
  createExternalEntityMappings: vi.fn(),
  deleteExternalEntityMapping: vi.fn(),
  getExternalEntityMappings: vi.fn(),
  getMappingPaymentTerms: vi.fn(),
  getQboAutomatedSalesTaxMode: vi.fn(),
  getQboCompanyCountryInfo: vi.fn(),
  getQboItems: vi.fn(),
  getQboTaxCodes: vi.fn(),
  getQboTerms: vi.fn(),
  getServices: vi.fn(),
  getTaxRegions: vi.fn(),
  getXeroAccounts: vi.fn(),
  getXeroItems: vi.fn(),
  getXeroTaxRates: vi.fn(),
  updateExternalEntityMapping: vi.fn(),
}));

vi.mock('@alga-psa/integrations/actions', () => actionsMock);

import { createCsvMappingModules } from '../csv/csvMappingModules';
import { createXeroCsvMappingModules } from '../csv/xeroCsvMappingModules';
import { createQboLiveMappingModules } from '../qbo/qboLiveMappingModules';
import { createXeroLiveMappingModules } from '../xero/xeroLiveMappingModules';
import {
  deleteDiscountMappingMessage,
  deleteMappingMessage,
  deleteMappingPermanentlyMessage,
  type ModuleTranslate,
} from './moduleText';
import type { AccountingMappingAlgaSearch, AccountingMappingModule } from './types';

const english = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../../server/public/locales/en/msp/integrations.json'), 'utf8')
);
const englishValue = (key: string): unknown =>
  key.split('.').reduce<any>((node, part) => node?.[part], english);

const clients = {} as AccountingMappingAlgaSearch;
const factories: Array<[string, (t?: ModuleTranslate) => AccountingMappingModule[]]> = [
  ['QuickBooks CSV', (t) => createCsvMappingModules(t, clients)],
  ['Xero CSV', (t) => createXeroCsvMappingModules(t, clients)],
  ['QuickBooks Online', (t) => createQboLiveMappingModules(t)],
  ['Xero', (t) => createXeroLiveMappingModules(t)],
];

/** Every text a module puts on screen, whichever names the delete dialog knows. */
function textsOf(module: AccountingMappingModule): string[] {
  const { dialog, deleteConfirmation, description, ...labels } = module.labels;
  return [
    ...Object.values(labels),
    ...(description === undefined ? [] : [description]),
    ...Object.values(dialog),
    deleteConfirmation.title,
    deleteConfirmation.message({ algaName: 'A', externalName: 'B' }),
    deleteConfirmation.message({ algaName: 'A' }),
    deleteConfirmation.message({ externalName: 'B' }),
    deleteConfirmation.message({}),
    ...(module.externalTarget
      ? [module.externalTarget.label, module.externalTarget.invalidNotice, ...module.externalTarget.kinds.map((kind) => kind.label)]
      : []),
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  actionsMock.getExternalEntityMappings.mockResolvedValue([]);
  actionsMock.getServices.mockResolvedValue({
    services: [{ service_id: 'svc-1', service_name: 'Firewall', item_kind: 'product', sku: 'FW-1' }],
  });
  actionsMock.getXeroItems.mockResolvedValue([{ id: 'item-1', name: 'Consulting', code: 'CONSULT', status: 'ACTIVE' }]);
  actionsMock.getXeroAccounts.mockResolvedValue([{ id: 'acct-1', name: 'Sales', code: '200', type: 'REVENUE' }]);
});

describe('mapping module texts', () => {
  it.each(factories)('%s: every text has a key whose English value is the code default', (_name, create) => {
    const asked = new Map<string, unknown>();
    const t: ModuleTranslate = (key, options) => {
      asked.set(key, options?.defaultValue);
      return `«${key}»`;
    };

    const texts = create(t).flatMap(textsOf);

    expect(texts.filter((text) => !text.startsWith('«'))).toEqual([]);
    for (const [key, defaultValue] of asked) {
      expect(englishValue(key), key).toBe(defaultValue);
    }
  });

  it('writes the delete confirmation as a whole sentence for the names it knows', () => {
    expect(deleteMappingMessage(undefined, { algaName: 'Backup', externalName: 'BK-1' })).toBe('Delete mapping for Backup ↔ BK-1?');
    expect(deleteMappingMessage(undefined, { algaName: 'Backup' })).toBe('Delete mapping for Backup?');
    expect(deleteMappingMessage(undefined, { externalName: 'BK-1' })).toBe('Delete mapping ↔ BK-1?');
    expect(deleteMappingMessage(undefined, {})).toBe('Delete mapping?');
    expect(deleteMappingPermanentlyMessage(undefined, { algaName: 'Backup', externalName: 'BK-1' })).toBe(
      'Delete mapping for Backup ↔ BK-1? This action cannot be undone.'
    );
    expect(deleteDiscountMappingMessage(undefined, { externalName: 'DISC' })).toBe(
      'Delete the discount mapping ↔ DISC? Invoices with automatic discounts will not export until a new one is added.'
    );
  });

  it('translates the Xero option names but keeps the English label for storage', async () => {
    const t: ModuleTranslate = (key, options) =>
      ({
        'integrations.accounting.modules.xero.target.itemOption': `Artikel · ${options?.name}`,
        'integrations.accounting.modules.xero.target.accountOption': `Erlöskonto · ${options?.name} (${options?.code})`,
        'integrations.accounting.modules.alga.product': `[Produkt] ${options?.name}`,
      })[key] ?? String(options?.defaultValue);
    const service = createXeroLiveMappingModules(t).find((module) => module.algaEntityType === 'service')!;

    const { algaEntities, externalEntities } = await service.load({ realmId: 'r', connectionId: 'c' });

    expect(externalEntities.map(({ name, storedName }) => ({ name, storedName }))).toEqual([
      { name: 'Artikel · Consulting (CONSULT)', storedName: 'Item · Consulting (CONSULT)' },
      { name: 'Erlöskonto · Sales (200)', storedName: 'Revenue account · Sales (200)' },
    ]);
    expect(algaEntities[0].name).toBe('[Produkt] Firewall (FW-1)');
  });
});
