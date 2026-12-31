import {
  createExternalEntityMapping,
  createExternalEntityMappings,
  deleteExternalEntityMapping,
  getExternalEntityMappings,
  getMappingPaymentTerms,
  getQboAutomatedSalesTaxMode,
  getQboCompanyCountryInfo,
  getQboItems,
  getQboTaxCodes,
  getQboTerms,
  getServices,
  getTaxRegions,
  updateExternalEntityMapping,
  type CreateMappingData,
  type ExternalEntityMapping,
  type QboTaxCode,
  type UpdateMappingData
} from '@alga-psa/integrations/actions';
import type { IService, ITaxRegion } from '@alga-psa/types';
import { QBO_PSEUDO_TAX_CODE_NON_TAXABLE, QBO_PSEUDO_TAX_CODE_TAXABLE } from '../../lib/qbo/types';
import { DISCOUNT_MAPPING_ENTITY_TYPE } from '@alga-psa/types';
import type {
  AccountingMappingBulkCreateInput,
  AccountingMappingBulkCreateResult,
  AccountingMappingContext,
  AccountingMappingEntityOption,
  AccountingMappingLoadResult,
  AccountingMappingModule
} from '@alga-psa/integrations/components';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  deleteDiscountMappingMessage,
  deleteMappingMessage,
  deleteMappingPermanentlyMessage,
  discountOptions,
  serviceOptionName,
  translate,
  type ModuleTranslate
} from '../accounting-mappings/moduleText';

const ADAPTER_TYPE = 'quickbooks_online';

type MappingLoadConfig<TAlga> = {
  context: AccountingMappingContext;
  algaEntityType: string;
  loadAlgaEntities: (context: AccountingMappingContext) => Promise<TAlga[]>;
  loadExternalEntities: (context: AccountingMappingContext) => Promise<AccountingMappingEntityOption[]>;
  mapAlga: (entity: TAlga) => AccountingMappingEntityOption;
};

type PaymentTermOption = Awaited<ReturnType<typeof getMappingPaymentTerms>>[number];

type DiscountOption = {
  id: string;
  name: string;
};

function throwIfActionError(value: unknown): void {
  if (isActionMessageError(value) || isActionPermissionError(value)) {
    throw new Error(getErrorMessage(value));
  }
}

/**
 * QBO's US pseudo tax codes, offered when the connected realm runs Automated
 * Sales Tax: TAX lets Intuit's AST engine pick the rate; NON opts a line out.
 * Intuit ships exactly these two on every US company file and no others can be
 * created, so the ids are literals rather than anything catalog-derived.
 */
export function getQboAstPseudoTaxCodes(t?: ModuleTranslate): Array<{ id: string; name: string }> {
  return [
    {
      id: QBO_PSEUDO_TAX_CODE_TAXABLE,
      name: translate(
        t,
        'integrations.qbo.taxCodes.pseudo.taxable',
        'TAX — taxable (Automated Sales Tax picks the rate)'
      )
    },
    {
      id: QBO_PSEUDO_TAX_CODE_NON_TAXABLE,
      name: translate(t, 'integrations.qbo.taxCodes.pseudo.nonTaxable', 'NON — non-taxable')
    }
  ];
}

function formatRatePercent(ratePercent: number): string {
  return `${Number(ratePercent.toFixed(3))}%`;
}

/**
 * Labels a whole tax-code catalog, disambiguating collisions.
 *
 * Intuit's support team has confirmed that Automated Sales Tax generates tax
 * codes with duplicate names on purpose — same name, different id, different
 * underlying rate set. Two entries reading "NM-Roosevelt-Roosevelt (5.5%)" give
 * the user no way to choose, so any label shared by more than one code carries
 * its QuickBooks id.
 */
export function formatQboTaxCodeOptions(
  taxCodes: QboTaxCode[],
  t?: ModuleTranslate
): Array<{ id: string; name: string }> {
  const labels = taxCodes.map((taxCode) => formatQboTaxCodeLabel(taxCode, t));

  const labelCounts = new Map<string, number>();
  for (const label of labels) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }

  return taxCodes.map((taxCode, index) => {
    const label = labels[index];
    return {
      id: taxCode.id,
      name:
        (labelCounts.get(label) ?? 0) > 1
          ? translate(t, 'integrations.qbo.taxCodes.labelWithId', '{{label}} · ID {{id}}', {
              label,
              id: taxCode.id
            })
          : label
    };
  });
}

/**
 * Builds a human-readable label for a QBO tax code: the name plus its combined
 * rate when known, else its description when that adds information. AST company
 * files carry auto-generated codes whose bare names are opaque without this.
 */
export function formatQboTaxCodeLabel(taxCode: QboTaxCode, t?: ModuleTranslate): string {
  const name = taxCode.name || taxCode.id;
  if (taxCode.ratePercent !== null && taxCode.ratePercent !== undefined) {
    return translate(t, 'integrations.qbo.taxCodes.labelWithRate', '{{name}} ({{rate}})', {
      name,
      rate: formatRatePercent(taxCode.ratePercent)
    });
  }
  if (taxCode.description && taxCode.description !== name) {
    return translate(t, 'integrations.qbo.taxCodes.labelWithDescription', '{{name}} — {{description}}', {
      name,
      description: taxCode.description
    });
  }
  return name;
}

export function createQboLiveMappingModules(t?: ModuleTranslate): AccountingMappingModule[] {
  const tab = (key: string, fallback: string) =>
    t ? t(`integrations.accounting.modules.tabs.${key}`, { defaultValue: fallback }) : fallback;
  return [
    createServiceModule(tab('itemsServices', 'Items / services'), t),
    createTaxCodeModule(tab('taxCodes', 'Tax codes'), t),
    createPaymentTermModule(tab('paymentTerms', 'Payment terms'), t),
    createDiscountModule(tab('discounts', 'Discounts'), t)
  ];
}

function createServiceModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'qbo-live-service-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: 'service',
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.qbo.itemsServices.description',
        'Map Alga services to QuickBooks items. Items are loaded live from the connected QuickBooks company.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.qbo.itemsServices.addButton', 'Add item mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
      externalColumn: translate(t, 'integrations.accounting.modules.qbo.itemsServices.externalColumn', 'QuickBooks item'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.qbo.itemsServices.addTitle', 'Add live QuickBooks item mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.qbo.itemsServices.editTitle', 'Edit live QuickBooks item mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
        externalField: translate(t, 'integrations.accounting.modules.qbo.itemsServices.externalColumn', 'QuickBooks item'),
        helpText: translate(
          t,
          'integrations.accounting.modules.qbo.itemsServices.helpText',
          'Choose the QuickBooks item that should be used when exporting this service.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.qbo.itemsServices.deleteTitle', 'Delete item mapping'),
        message: (names) => deleteMappingPermanentlyMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbo-live-item-mapping-button',
      table: 'qbo-live-item-mappings-table',
      dialog: 'qbo-live-item-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbo-live-item-mapping-dialog',
      editMenuPrefix: 'edit-qbo-live-item-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbo-live-item-mapping-menu-item-'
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
        loadExternalEntities: async (currentContext) => {
          const itemsResult = await getQboItems({ realmId: currentContext.realmId ?? null });
          throwIfActionError(itemsResult);
          const items = itemsResult as Array<{ id: string; name: string }>;
          return items.map((item) => ({
            id: item.id,
            name: item.name,
            baseName: item.name
          }));
        },
        mapAlga: (service) => ({
          id: service.service_id,
          name: serviceOptionName(t, service),
          code: service.sku ?? undefined,
          baseName: service.service_name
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
    update(_context, mappingId, input) {
      return updateMapping(mappingId, input);
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    },
    createMany(context, inputs) {
      return createManyMappings({ context, inputs, algaEntityType: 'service', t });
    }
  };
}

function createTaxCodeModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'qbo-live-tax-code-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: 'tax_code',
    externalEntityType: 'TaxCode',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.qbo.taxCodes.description',
        'Map Alga tax regions to QuickBooks tax codes from the connected QuickBooks company.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.qbo.taxCodes.addButton', 'Add tax code mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
      externalColumn: translate(t, 'integrations.accounting.modules.qbo.taxCodes.externalColumn', 'QuickBooks tax code'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.qbo.taxCodes.addTitle', 'Add live QuickBooks tax mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.qbo.taxCodes.editTitle', 'Edit live QuickBooks tax mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
        externalField: translate(t, 'integrations.accounting.modules.qbo.taxCodes.externalColumn', 'QuickBooks tax code'),
        helpText: translate(
          t,
          'integrations.accounting.modules.qbo.taxCodes.helpText',
          'Select the QuickBooks tax code that should be exported for this Alga tax region.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.qbo.taxCodes.deleteTitle', 'Delete tax code mapping'),
        message: (names) => deleteMappingMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    elements: {
      addButton: 'add-qbo-live-taxcode-mapping-button',
      table: 'qbo-live-taxcode-mappings-table',
      dialog: 'qbo-live-taxcode-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbo-live-taxcode-mapping-dialog',
      editMenuPrefix: 'edit-qbo-live-taxcode-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbo-live-taxcode-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<ITaxRegion>({
        context,
        algaEntityType: 'tax_code',
        loadAlgaEntities: getTaxRegions,
        loadExternalEntities: async (currentContext) => {
          const realmId = currentContext.realmId ?? null;
          const [taxCodesResult, astResult, countryResult] = await Promise.all([
            getQboTaxCodes({ realmId }),
            getQboAutomatedSalesTaxMode({ realmId }),
            getQboCompanyCountryInfo({ realmId })
          ]);
          throwIfActionError(taxCodesResult);
          throwIfActionError(astResult);
          throwIfActionError(countryResult);

          const astEnabled = (astResult as { enabled: boolean }).enabled;

          // On a US Automated Sales Tax company Intuit accepts only TAX and
          // NON as a line tax code and faults on every other id ("Invalid Line
          // TaxCode", 6100) — so offering the company's own catalog here is
          // offering a trap. Non-US AST companies (Canadian "HST ON", "GST",
          // "PST BC") use their custom codes for real, and keep the full list.
          if (astEnabled && (countryResult as { isUnitedStates: boolean }).isUnitedStates) {
            return getQboAstPseudoTaxCodes(t);
          }

          const taxCodes = taxCodesResult as QboTaxCode[];
          const options = formatQboTaxCodeOptions(taxCodes, t);

          if (astEnabled) {
            const catalogIds = new Set(options.map((option) => option.id));
            return [
              ...getQboAstPseudoTaxCodes(t).filter((pseudo) => !catalogIds.has(pseudo.id)),
              ...options
            ];
          }

          return options;
        },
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
    },
    createMany(context, inputs) {
      return createManyMappings({ context, inputs, algaEntityType: 'tax_code', t });
    }
  };
}

function createPaymentTermModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'qbo-live-payment-term-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: 'payment_term',
    externalEntityType: 'Term',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.qbo.paymentTerms.description',
        'Map Alga payment terms to QuickBooks terms from the connected QuickBooks company.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.addButton', 'Add payment term mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.paymentTerm', 'Alga payment term'),
      externalColumn: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.externalColumn', 'QuickBooks term'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.addTitle', 'Add live QuickBooks term mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.editTitle', 'Edit live QuickBooks term mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.paymentTerm', 'Alga payment term'),
        externalField: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.externalColumn', 'QuickBooks term'),
        helpText: translate(
          t,
          'integrations.accounting.modules.qbo.paymentTerms.helpText',
          'Select the QuickBooks term that matches this Alga payment term.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.qbo.paymentTerms.deleteTitle', 'Delete payment term mapping'),
        message: (names) => deleteMappingMessage(t, names)
      }
    },
    elements: {
      addButton: 'add-qbo-live-term-mapping-button',
      table: 'qbo-live-term-mappings-table',
      dialog: 'qbo-live-term-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbo-live-term-mapping-dialog',
      editMenuPrefix: 'edit-qbo-live-term-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbo-live-term-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<PaymentTermOption>({
        context,
        algaEntityType: 'payment_term',
        loadAlgaEntities: () => getMappingPaymentTerms(),
        loadExternalEntities: async (currentContext) => {
          const termsResult = await getQboTerms({ realmId: currentContext.realmId ?? null });
          throwIfActionError(termsResult);
          return Array.isArray(termsResult) ? termsResult : [];
        },
        mapAlga: (term) => term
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
    },
    createMany(context, inputs) {
      return createManyMappings({ context, inputs, algaEntityType: 'payment_term', t });
    }
  };
}

function createDiscountModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'qbo-live-discount-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.qbo.discounts.description',
        'Choose the QuickBooks item that automatic contract discounts post to. Discount lines have no Alga service, so they need their own item.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.qbo.discounts.addButton', 'Add discount mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
      externalColumn: translate(t, 'integrations.accounting.modules.qbo.discounts.externalColumn', 'QuickBooks item'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.qbo.discounts.addTitle', 'Add live QuickBooks discount mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.qbo.discounts.editTitle', 'Edit live QuickBooks discount mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
        externalField: translate(t, 'integrations.accounting.modules.qbo.discounts.externalColumn', 'QuickBooks item'),
        helpText: translate(
          t,
          'integrations.accounting.modules.qbo.discounts.helpText',
          'Select the QuickBooks item that discount lines should be exported as.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.qbo.discounts.deleteTitle', 'Delete discount mapping'),
        message: (names) => deleteDiscountMappingMessage(t, names)
      }
    },
    elements: {
      addButton: 'add-qbo-live-discount-mapping-button',
      table: 'qbo-live-discount-mappings-table',
      dialog: 'qbo-live-discount-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-qbo-live-discount-mapping-dialog',
      editMenuPrefix: 'edit-qbo-live-discount-mapping-menu-item-',
      deleteMenuPrefix: 'delete-qbo-live-discount-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<DiscountOption>({
        context,
        algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
        loadAlgaEntities: async () => discountOptions(t),
        loadExternalEntities: async (currentContext) => {
          const itemsResult = await getQboItems({ realmId: currentContext.realmId ?? null });
          throwIfActionError(itemsResult);
          const items = itemsResult as Array<{ id: string; name: string }>;
          return items.map((item) => ({ id: item.id, name: item.name }));
        },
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

async function loadMappings<TAlga>({
  context,
  algaEntityType,
  loadAlgaEntities,
  loadExternalEntities,
  mapAlga
}: MappingLoadConfig<TAlga>): Promise<AccountingMappingLoadResult> {
  const externalRealmId = context.realmId ?? null;

  const [mappings, algaEntities, externalEntities] = await Promise.all([
    getExternalEntityMappings({
      integrationType: ADAPTER_TYPE,
      algaEntityType,
      externalRealmId
    }),
    loadAlgaEntities(context),
    loadExternalEntities(context)
  ]);
  throwIfActionError(mappings);
  throwIfActionError(algaEntities);

  return {
    mappings: mappings as ExternalEntityMapping[],
    algaEntities: algaEntities.map(mapAlga),
    externalEntities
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

// LEVERAGE: pattern bulk-create-many — same createMany helper as xeroLiveMappingModules (QBO has no per-row prepare step).
async function createManyMappings({
  context,
  inputs,
  algaEntityType,
  t
}: {
  context: AccountingMappingContext;
  inputs: AccountingMappingBulkCreateInput[];
  algaEntityType: string;
  t?: ModuleTranslate;
}): Promise<AccountingMappingBulkCreateResult[]> {
  if (inputs.length === 0) return [];
  const payloads: CreateMappingData[] = inputs.map((input) => ({
    integration_type: ADAPTER_TYPE,
    alga_entity_type: algaEntityType,
    alga_entity_id: input.algaEntityId,
    external_entity_id: input.externalEntityId,
    external_realm_id: context.realmId ?? null,
    metadata: input.metadata ?? null
  }));
  const response = await createExternalEntityMappings(payloads);
  throwIfActionError(response);
  const byEntity = new Map(
    (response as Array<{
      alga_entity_id: string;
      ok: boolean;
      mapping?: ExternalEntityMapping;
      error?: string;
    }>).map((row) => [row.alga_entity_id, row])
  );
  return inputs.map((input) => {
    const row = byEntity.get(input.algaEntityId);
    return row
      ? { algaEntityId: input.algaEntityId, ok: row.ok, mapping: row.mapping, error: row.error }
      : { algaEntityId: input.algaEntityId, ok: false, error: translate(t, 'integrations.accounting.bulk.status.noResult', 'No result was returned for this row.') };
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
    external_entity_id: input.externalEntityId
  };

  // An omitted metadata leaves the stored value alone; only an explicit null
  // clears it. Coercing undefined to null here would erase module-owned keys
  // the caller never had a chance to resend.
  if (input.metadata !== undefined) {
    payload.metadata = input.metadata;
  }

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
