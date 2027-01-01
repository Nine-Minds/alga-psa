import {
  createExternalEntityMapping,
  deleteExternalEntityMapping,
  getExternalEntityMappings,
  updateExternalEntityMapping,
  type CreateMappingData,
  type ExternalEntityMapping,
  type UpdateMappingData
} from '@alga-psa/integrations/actions';
import { getServices } from '@alga-psa/integrations/actions';
import { getTaxRegions } from '@alga-psa/integrations/actions';
import type { IClient, IService, ITaxRegion } from '@alga-psa/types';
import type {
  AccountingMappingContext,
  AccountingMappingModule,
  AccountingMappingLoadResult
} from '@alga-psa/integrations/components';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { createClientAlgaSearch } from '../accounting-mappings/clientAlgaSearch';
import type { AccountingMappingAlgaSearch } from '../accounting-mappings/types';
import { DISCOUNT_MAPPING_ENTITY_TYPE } from '@alga-psa/types';
import {
  deleteDiscountMappingMessage,
  deleteMappingMessage,
  deleteMappingPermanentlyMessage,
  discountOptions,
  serviceOptionName,
  translate,
  type ModuleTranslate
} from '../accounting-mappings/moduleText';

const ADAPTER_TYPE = 'xero_csv';

type MappingLoadConfig<TAlga> = {
  context: AccountingMappingContext;
  algaEntityType: string;
  loadAlgaEntities: (context: AccountingMappingContext) => Promise<TAlga[]>;
  mapAlga: (entity: TAlga) => { id: string; name: string };
};

type DiscountOption = {
  id: string;
  name: string;
};

function throwIfActionError(value: unknown): void {
  if (isActionMessageError(value) || isActionPermissionError(value)) {
    throw new Error(getErrorMessage(value));
  }
}

export function createXeroCsvMappingModules(
  t?: ModuleTranslate,
  clients: AccountingMappingAlgaSearch = createClientAlgaSearch(undefined)
): AccountingMappingModule[] {
  const tab = (key: string, fallback: string) =>
    t ? t(`integrations.accounting.modules.tabs.${key}`, { defaultValue: fallback }) : fallback;
  return [
    createClientModule(tab('clients', 'Clients'), clients, t),
    createServiceModule(tab('itemsServices', 'Items / services'), t),
    createTaxCodeModule(tab('taxCodes', 'Tax codes'), t),
    createDiscountModule(tab('discounts', 'Discounts'), t)
  ];
}

function createClientModule(tabLabel: string, clients: AccountingMappingAlgaSearch, t?: ModuleTranslate): AccountingMappingModule {
  return {
    algaSearch: clients,
    id: 'xero-csv-client-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'client',
    externalEntityType: 'Contact',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xeroCsv.clients.description',
        'Map Alga clients to Xero contact names. The contact name appears in the "ContactName" column of the CSV export.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xeroCsv.clients.addButton', 'Add client mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.client', 'Alga client'),
      externalColumn: translate(t, 'integrations.accounting.modules.xeroCsv.clients.externalColumn', 'Xero contact'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xeroCsv.clients.addTitle', 'Add Xero contact mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xeroCsv.clients.editTitle', 'Edit Xero contact mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.client', 'Alga client'),
        externalField: translate(t, 'integrations.accounting.modules.xeroCsv.clients.externalField', 'Xero contact name'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xeroCsv.clients.helpText',
          'Enter the exact contact name as it appears in Xero.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xeroCsv.clients.deleteTitle', 'Delete client mapping'),
        message: (names) => deleteMappingPermanentlyMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-xero-csv-client-mapping-button',
      table: 'xero-csv-client-mappings-table',
      dialog: 'xero-csv-client-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-csv-client-mapping-dialog',
      editMenuPrefix: 'edit-xero-csv-client-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-csv-client-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<IClient>({
        context,
        algaEntityType: 'client',
        // Clients are searched on the server (algaSearch); the engine names the mapped ones.
        loadAlgaEntities: async () => [],
        mapAlga: (client) => ({
          id: client.client_id,
          name: client.client_name
        })
      });
    },
    create(context, input) {
      return createMapping({
        context,
        input,
        algaEntityType: 'client'
      });
    },
    update(_context, mappingId, input) {
      return updateMapping(mappingId, input);
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    }
  };
}

function createServiceModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'xero-csv-service-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'service',
    externalEntityType: 'Item',
    overridesKey: 'itemMappingOverrides',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xeroCsv.itemsServices.description',
        'Map Alga services to Xero inventory item codes. The item code appears in the "InventoryItemCode" column of the CSV export.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.addButton', 'Add item mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
      externalColumn: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.externalColumn', 'Xero item'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.addTitle', 'Add Xero item mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.editTitle', 'Edit Xero item mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
        externalField: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.externalField', 'Xero item code'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xeroCsv.itemsServices.helpText',
          'Enter the item code from Xero (found in Products and Services).'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xeroCsv.itemsServices.deleteTitle', 'Delete item mapping'),
        message: (names) => deleteMappingPermanentlyMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-xero-csv-item-mapping-button',
      table: 'xero-csv-item-mappings-table',
      dialog: 'xero-csv-item-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-csv-item-mapping-dialog',
      editMenuPrefix: 'edit-xero-csv-item-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-csv-item-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<IServicesResult>({
        context,
        algaEntityType: 'service',
        loadAlgaEntities: async () => {
          const response = await getServices(1, 999, { item_kind: 'any' });
          return response.services.map(
            (service): IServicesResult => ({
              service_id: service.service_id,
              service_name: service.service_name,
              item_kind: service.item_kind,
              sku: service.sku ?? null
            })
          );
        },
        mapAlga: (service) => ({
          id: service.service_id,
          name: serviceOptionName(t, service)
        })
      });
    },
    create(context, input) {
      return createMapping({
        context,
        input,
        algaEntityType: 'service'
      });
    },
    update(context, mappingId, input) {
      return updateMapping(mappingId, input);
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    }
  };
}

function createDiscountModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'xero-csv-discount-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xeroCsv.discounts.description',
        'Choose the Xero item code that automatic contract discounts post to. Discount lines have no Alga service, so they need their own item.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.addButton', 'Add discount mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
      externalColumn: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.externalColumn', 'Xero item'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.addTitle', 'Add Xero discount mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.editTitle', 'Edit Xero discount mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
        externalField: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.externalField', 'Xero item code'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xeroCsv.discounts.helpText',
          'Enter the item code from Xero that discount lines should be exported as.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xeroCsv.discounts.deleteTitle', 'Delete discount mapping'),
        message: (names) => deleteDiscountMappingMessage(t, names)
      }
    },
    elements: {
      addButton: 'add-xero-csv-discount-mapping-button',
      table: 'xero-csv-discount-mappings-table',
      dialog: 'xero-csv-discount-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-csv-discount-mapping-dialog',
      editMenuPrefix: 'edit-xero-csv-discount-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-csv-discount-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<DiscountOption>({
        context,
        algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
        loadAlgaEntities: async () => discountOptions(t),
        mapAlga: (discount) => discount
      });
    },
    create(context, input) {
      return createMapping({
        context,
        input,
        algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE
      });
    },
    update(_context, mappingId, input) {
      return updateMapping(mappingId, input);
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    }
  };
}

function createTaxCodeModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'xero-csv-tax-code-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'tax_code',
    externalEntityType: 'TaxType',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xeroCsv.taxCodes.description',
        'Map Alga tax regions to Xero tax types. The tax type appears in the "TaxType" column of the CSV export. Find tax types in Xero under Settings → Tax Rates.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.addButton', 'Add tax code mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
      externalColumn: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.externalColumn', 'Xero tax type'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.addTitle', 'Add Xero tax type mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.editTitle', 'Edit Xero tax type mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
        externalField: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.externalColumn', 'Xero tax type'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xeroCsv.taxCodes.helpText',
          'Enter the tax type code from Xero (e.g., OUTPUT2, ZERORATEDINPUT, TAX001). Find these under Settings → Tax Rates in Xero.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xeroCsv.taxCodes.deleteTitle', 'Delete tax code mapping'),
        message: (names) => deleteMappingMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-xero-csv-taxcode-mapping-button',
      table: 'xero-csv-taxcode-mappings-table',
      dialog: 'xero-csv-taxcode-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-csv-taxcode-mapping-dialog',
      editMenuPrefix: 'edit-xero-csv-taxcode-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-csv-taxcode-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<ITaxRegion>({
        context,
        algaEntityType: 'tax_code',
        loadAlgaEntities: getTaxRegions,
        mapAlga: (region) => ({
          id: region.region_code,
          name: region.region_name ?? region.region_code
        })
      });
    },
    create(context, input) {
      return createMapping({
        context,
        input,
        algaEntityType: 'tax_code'
      });
    },
    update(_context, mappingId, input) {
      return updateMapping(mappingId, input);
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    }
  };
}

async function loadMappings<TAlga>({
  context,
  algaEntityType,
  loadAlgaEntities,
  mapAlga
}: MappingLoadConfig<TAlga>): Promise<AccountingMappingLoadResult> {
  const externalRealmId = context.realmId ?? null;

  const [mappings, algaEntities] = await Promise.all([
    getExternalEntityMappings({
      integrationType: ADAPTER_TYPE,
      algaEntityType,
      externalRealmId
    }),
    loadAlgaEntities(context)
  ]);
  throwIfActionError(mappings);

  return {
    mappings: mappings as ExternalEntityMapping[],
    algaEntities: algaEntities.map(mapAlga),
    externalEntities: []
  };
}

function createMapping({
  context,
  input,
  algaEntityType
}: {
  context: AccountingMappingContext;
  input: {
    algaEntityId: string;
    externalEntityId: string;
    metadata?: Record<string, unknown> | null;
  };
  algaEntityType: string;
}): Promise<ExternalEntityMapping> {
  const payload: CreateMappingData = {
    integration_type: ADAPTER_TYPE,
    alga_entity_type: algaEntityType,
    alga_entity_id: input.algaEntityId,
    external_entity_id: input.externalEntityId,
    external_realm_id: context.realmId ?? null,
    metadata: input.metadata ?? null
  };

  return createExternalEntityMapping(payload).then((result) => {
    throwIfActionError(result);
    return result as ExternalEntityMapping;
  });
}

function updateMapping(
  mappingId: string,
  input: {
    algaEntityId?: string;
    externalEntityId: string;
    metadata?: Record<string, unknown> | null;
  }
): Promise<ExternalEntityMapping> {
  const payload: UpdateMappingData = {
    external_entity_id: input.externalEntityId,
    metadata: input.metadata ?? null
  };

  // Include alga_entity_id if provided (allows changing the Alga entity)
  if (input.algaEntityId) {
    payload.alga_entity_id = input.algaEntityId;
  }

  return updateExternalEntityMapping(mappingId, payload).then((result) => {
    throwIfActionError(result);
    return result as ExternalEntityMapping;
  });
}

type IServicesResult = Pick<IService, 'service_id' | 'service_name'> & {
  item_kind?: IService['item_kind'];
  sku?: string | null;
};
