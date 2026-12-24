import {
  createExternalEntityMapping,
  deleteExternalEntityMapping,
  getExternalEntityMappings,
  getMappingPaymentTerms,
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
import {
  AUTOMATIC_DISCOUNT_MAPPING_ID,
  DISCOUNT_MAPPING_ENTITY_TYPE
} from '@alga-psa/types';

const ADAPTER_TYPE = 'quickbooks_csv';

type MappingLoadConfig<TAlga> = {
  context: AccountingMappingContext;
  algaEntityType: string;
  loadAlgaEntities: (context: AccountingMappingContext) => Promise<TAlga[]>;
  mapAlga: (entity: TAlga) => { id: string; name: string };
};

type PaymentTermOption = Awaited<ReturnType<typeof getMappingPaymentTerms>>[number];

type TFn = (key: string, options?: Record<string, unknown>) => string;

type DiscountOption = {
  id: string;
  name: string;
};

const DISCOUNT_OPTIONS: DiscountOption[] = [
  { id: AUTOMATIC_DISCOUNT_MAPPING_ID, name: 'Automatic contract discounts' }
];

function throwIfActionError(value: unknown): void {
  if (isActionMessageError(value) || isActionPermissionError(value)) {
    throw new Error(getErrorMessage(value));
  }
}

export function createCsvMappingModules(
  t?: TFn,
  clients: AccountingMappingAlgaSearch = createClientAlgaSearch(undefined)
): AccountingMappingModule[] {
  const tab = (key: string, fallback: string) =>
    t ? t(`integrations.accounting.modules.tabs.${key}`, { defaultValue: fallback }) : fallback;
  return [
    createCustomerModule(tab('clients', 'Clients'), clients),
    createServiceModule(tab('itemsServices', 'Items / services')),
    createTaxCodeModule(tab('taxCodes', 'Tax codes')),
    createPaymentTermModule(tab('paymentTerms', 'Payment terms')),
    createDiscountModule(tab('discounts', 'Discounts'))
  ];
}

function createCustomerModule(tabLabel: string, clients: AccountingMappingAlgaSearch): AccountingMappingModule {
  return {
    algaSearch: clients,
    id: 'qbcsv-customer-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'client',
    externalEntityType: 'Customer',
    labels: {
      tab: tabLabel,
      addButton: 'Add client mapping',
      algaColumn: 'Alga client',
      externalColumn: 'QuickBooks customer',
      dialog: {
        addTitle: 'Add QuickBooks customer mapping',
        editTitle: 'Edit QuickBooks customer mapping',
        algaField: 'Alga client',
        externalField: 'QuickBooks customer'
      },
      deleteConfirmation: {
        title: 'Delete client mapping',
        message: ({ algaName, externalName }) =>
          `Delete mapping${algaName ? ` for ${algaName}` : ''}${
            externalName ? ` ↔ ${externalName}` : ''
          }? This action cannot be undone.`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel'
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbcsv-customer-mapping-button',
      table: 'qbcsv-customer-mappings-table',
      dialog: 'qbcsv-customer-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbcsv-customer-mapping-dialog',
      editMenuPrefix: 'edit-qbcsv-customer-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbcsv-customer-mapping-menu-item-'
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

function createServiceModule(tabLabel: string): AccountingMappingModule {
  return {
    id: 'qbcsv-service-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'service',
    externalEntityType: 'Item',
    overridesKey: 'itemMappingOverrides',
    labels: {
      tab: tabLabel,
      addButton: 'Add item mapping',
      algaColumn: 'Alga service',
      externalColumn: 'QuickBooks item',
      dialog: {
        addTitle: 'Add QuickBooks item mapping',
        editTitle: 'Edit QuickBooks item mapping',
        algaField: 'Alga service',
        externalField: 'QuickBooks item'
      },
      deleteConfirmation: {
        title: 'Delete item mapping',
        message: ({ algaName, externalName }) =>
          `Delete mapping${algaName ? ` for ${algaName}` : ''}${
            externalName ? ` ↔ ${externalName}` : ''
          }? This action cannot be undone.`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel'
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbcsv-item-mapping-button',
      table: 'qbcsv-item-mappings-table',
      dialog: 'qbcsv-item-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbcsv-item-mapping-dialog',
      editMenuPrefix: 'edit-qbcsv-item-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbcsv-item-mapping-menu-item-'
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
          name:
            `${service.item_kind === 'product' ? '[Product] ' : ''}${service.service_name}` +
            (service.sku ? ` (${service.sku})` : '')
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

function createDiscountModule(tabLabel: string): AccountingMappingModule {
  return {
    id: 'qbcsv-discount-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: 'Choose the QuickBooks item that automatic contract discounts post to. Discount lines have no Alga service, so they need their own item.',
      addButton: 'Add discount mapping',
      algaColumn: 'Alga discount',
      externalColumn: 'QuickBooks item',
      dialog: {
        addTitle: 'Add QuickBooks discount mapping',
        editTitle: 'Edit QuickBooks discount mapping',
        algaField: 'Alga discount',
        externalField: 'QuickBooks item name',
        helpText: 'Enter the QuickBooks item name that discount lines should be exported as.'
      },
      deleteConfirmation: {
        title: 'Delete discount mapping',
        message: ({ externalName }) =>
          `Delete the discount mapping${externalName ? ` ↔ ${externalName}` : ''}? Invoices with automatic discounts will not export until a new one is added.`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel'
      }
    },
    elements: {
      addButton: 'add-qbcsv-discount-mapping-button',
      table: 'qbcsv-discount-mappings-table',
      dialog: 'qbcsv-discount-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbcsv-discount-mapping-dialog',
      editMenuPrefix: 'edit-qbcsv-discount-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbcsv-discount-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<DiscountOption>({
        context,
        algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
        loadAlgaEntities: async () => DISCOUNT_OPTIONS,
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

function createTaxCodeModule(tabLabel: string): AccountingMappingModule {
  return {
    id: 'qbcsv-tax-code-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'tax_code',
    externalEntityType: 'TaxCode',
    labels: {
      tab: tabLabel,
      addButton: 'Add tax code mapping',
      algaColumn: 'Alga tax region',
      externalColumn: 'QuickBooks tax code',
      dialog: {
        addTitle: 'Add QuickBooks tax code mapping',
        editTitle: 'Edit QuickBooks tax code mapping',
        algaField: 'Alga tax region',
        externalField: 'QuickBooks tax code'
      },
      deleteConfirmation: {
        title: 'Delete tax code mapping',
        message: ({ algaName, externalName }) =>
          `Delete mapping${algaName ? ` for ${algaName}` : ''}${
            externalName ? ` ↔ ${externalName}` : ''
          }?`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel'
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbcsv-taxcode-mapping-button',
      table: 'qbcsv-taxcode-mappings-table',
      dialog: 'qbcsv-taxcode-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbcsv-taxcode-mapping-dialog',
      editMenuPrefix: 'edit-qbcsv-taxcode-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbcsv-taxcode-mapping-menu-item-'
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

function createPaymentTermModule(tabLabel: string): AccountingMappingModule {
  return {
    id: 'qbcsv-term-mappings',
    adapterType: ADAPTER_TYPE,
    manualExternalEntry: true,
    algaEntityType: 'payment_term',
    externalEntityType: 'Term',
    labels: {
      tab: tabLabel,
      addButton: 'Add term mapping',
      algaColumn: 'Alga payment term',
      externalColumn: 'QuickBooks term',
      dialog: {
        addTitle: 'Add QuickBooks term mapping',
        editTitle: 'Edit QuickBooks term mapping',
        algaField: 'Alga payment term',
        externalField: 'QuickBooks term'
      },
      deleteConfirmation: {
        title: 'Delete term mapping',
        message: ({ algaName, externalName }) =>
          `Delete mapping${algaName ? ` for ${algaName}` : ''}${
            externalName ? ` ↔ ${externalName}` : ''
          }?`,
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel'
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbcsv-term-mapping-button',
      table: 'qbcsv-term-mappings-table',
      dialog: 'qbcsv-term-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbcsv-term-mapping-dialog',
      editMenuPrefix: 'edit-qbcsv-term-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbcsv-term-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<PaymentTermOption>({
        context,
        algaEntityType: 'payment_term',
        loadAlgaEntities: () => getMappingPaymentTerms(),
        mapAlga: term => term
      });
    },
    create(context, input) {
      return createMapping({
        context,
        input,
        algaEntityType: 'payment_term'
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
  throwIfActionError(algaEntities);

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
