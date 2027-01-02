import {
  createExternalEntityMapping,
  createExternalEntityMappings,
  deleteExternalEntityMapping,
  getExternalEntityMappings,
  getServices,
  getTaxRegions,
  getXeroAccounts,
  getXeroItems,
  getXeroTaxRates,
  updateExternalEntityMapping,
  type CreateMappingData,
  type ExternalEntityMapping,
  type UpdateMappingData
} from '@alga-psa/integrations/actions';
import type { IService, ITaxRegion } from '@alga-psa/types';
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
  readXeroServiceTargetKind,
  XERO_SALES_ACCOUNT_TYPES,
  XERO_TARGET_KIND_METADATA_KEY,
  type XeroServiceTargetKind
} from '../../lib/xero/xeroServiceMappingTarget';
import {
  DISCOUNT_MAPPING_ENTITY_TYPE,
  isSharedMappingTarget
} from '@alga-psa/types';
import {
  deleteDiscountMappingMessage,
  deleteMappingMessage,
  deleteMappingPermanentlyMessage,
  discountOptions,
  serviceOptionName,
  translate,
  type ModuleTranslate
} from '../accounting-mappings/moduleText';
import { formatTaxRegionDisplayLabel } from './xeroTaxMappingGaps';

/** Shared-policy answer for a Xero target kind (item = exclusive, account = shareable). */
const xeroKindIsShareable = (kindId: string) =>
  isSharedMappingTarget('xero', 'service', { [XERO_TARGET_KIND_METADATA_KEY]: kindId });

const ADAPTER_TYPE = 'xero';

/**
 * UI option ids for the service module are kind-prefixed (`item:CONSULT`,
 * `account:200`) so identical Item and Account codes can never collide in the
 * picker or the table lookup. The prefix is a UI addressing concern only —
 * the persisted mapping stores the bare code plus an explicit
 * `metadata.xeroTargetKind`.
 */
const KIND_PREFIXES: Record<XeroServiceTargetKind, string> = {
  item: 'item:',
  account: 'account:'
};

function toOptionId(kind: XeroServiceTargetKind, code: string): string {
  return `${KIND_PREFIXES[kind]}${code}`;
}

function parseOptionId(optionId: string): { kind: XeroServiceTargetKind; code: string } {
  for (const [kind, prefix] of Object.entries(KIND_PREFIXES) as Array<
    [XeroServiceTargetKind, string]
  >) {
    if (optionId.startsWith(prefix)) {
      return { kind, code: optionId.slice(prefix.length) };
    }
  }
  // Fail fast: the picker only produces prefixed ids, so anything else is a
  // caller bug — persisting it could save an untyped mapping.
  throw new Error(`Xero service mapping selection "${optionId}" is missing its item/account kind.`);
}

/** A Xero catalog record in DELETED/ARCHIVED state is unusable for new mappings. */
function isUsableStatus(status: string | undefined): boolean {
  if (!status) return true;
  const normalized = status.toUpperCase();
  return normalized !== 'DELETED' && normalized !== 'ARCHIVED';
}

type MappingLoadConfig<TAlga> = {
  context: AccountingMappingContext;
  algaEntityType: string;
  loadAlgaEntities: (context: AccountingMappingContext) => Promise<TAlga[]>;
  loadExternalEntities: (context: AccountingMappingContext) => Promise<AccountingMappingEntityOption[]>;
  mapAlga: (entity: TAlga) => AccountingMappingEntityOption;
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

export function createXeroLiveMappingModules(t?: ModuleTranslate): AccountingMappingModule[] {
  const tab = (key: string, fallback: string) =>
    t ? t(`integrations.accounting.modules.tabs.${key}`, { defaultValue: fallback }) : fallback;
  return [
    createServiceModule(tab('itemsServices', 'Items / services'), t),
    createTaxCodeModule(tab('taxCodes', 'Tax codes'), t),
    createDiscountModule(tab('discounts', 'Discounts'), t)
  ];
}

/** Xero Items plus revenue Accounts, as one picker list (service and discount mappings). */
async function loadItemOrAccountOptions(currentContext: { connectionId?: string | null }, t?: ModuleTranslate) {
  const connectionId = currentContext.connectionId ?? null;
  const [itemsResult, accountsResult] = await Promise.all([
    getXeroItems(connectionId),
    getXeroAccounts(connectionId)
  ]);
  throwIfActionError(itemsResult);
  throwIfActionError(accountsResult);

  const items = itemsResult as Array<{
    id: string;
    name: string;
    code?: string;
    status?: string;
  }>;
  const accounts = accountsResult as Array<{
    id: string;
    name: string;
    code?: string;
    type?: string;
  }>;

  const itemOptions = items
    .filter((item) => isUsableStatus(item.status))
    .map((item) => {
      const name = item.code ? `${item.name} (${item.code})` : item.name;
      return {
        id: toOptionId('item', item.code ?? item.id),
        name: translate(t, 'integrations.accounting.modules.xero.target.itemOption', 'Item · {{name}}', { name }),
        storedName: `Item · ${name}`,
        kind: 'item' as const,
        code: (item.code ?? item.id).trim(),
        baseName: item.name
      };
    });

  // Account mode sends the code as the invoice line AccountCode, so
  // only accounts Xero accepts on ACCREC sales lines are offered:
  // active (getXeroAccounts already filters status), revenue-class
  // type, and carrying a non-empty code.
  const accountOptions = accounts
    .filter(
      (account) =>
        Boolean(account.code && account.code.trim()) &&
        XERO_SALES_ACCOUNT_TYPES.has((account.type ?? '').toUpperCase())
    )
    .map((account) => {
      const code = account.code!.trim();
      return {
        id: toOptionId('account', code),
        name: translate(
          t,
          'integrations.accounting.modules.xero.target.accountOption',
          'Revenue account · {{name}} ({{code}})',
          { name: account.name, code }
        ),
        storedName: `Revenue account · ${account.name} (${code})`,
        kind: 'account' as const,
        code,
        baseName: account.name
      };
    });

  return [...itemOptions, ...accountOptions];
}

function createServiceModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'xero-live-service-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: 'service',
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xero.itemsServices.description',
        'Map each Alga service to a Xero target. "Xero item" sends the item code (ItemCode) from your Products and Services catalog. "Xero revenue account" is for organisations that invoice without items: lines are sent with the account code (AccountCode) only. Item codes and account codes are different Xero concepts — a value like 200 can exist in both catalogs, so pick the target type explicitly. Tracking categories may be referenced in the metadata JSON as `tracking`.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xero.itemsServices.addButton', 'Add service mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
      externalColumn: translate(t, 'integrations.accounting.modules.xero.itemsServices.externalColumn', 'Xero target'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xero.itemsServices.addTitle', 'Add live Xero service mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xero.itemsServices.editTitle', 'Edit live Xero service mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.service', 'Alga service'),
        externalField: translate(t, 'integrations.accounting.modules.xero.itemsServices.externalField', 'Xero item or account'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xero.itemsServices.helpText',
          'Xero item code and account code are different concepts: an item comes from Products and Services, while a revenue account comes from the chart of accounts. Choose the target type first, then pick the record. Optional metadata JSON may include {"tracking":[{"name":"Region","option":"North"}]}; item mappings may also set {"accountCode":"200"}.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xero.itemsServices.deleteTitle', 'Delete service mapping'),
        message: (names) => deleteMappingPermanentlyMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    externalTarget: {
      label: translate(t, 'integrations.accounting.modules.xero.target.label', 'Map to'),
      kinds: [
        { id: 'item', label: translate(t, 'integrations.accounting.modules.xero.target.item', 'Xero item') },
        { id: 'account', label: translate(t, 'integrations.accounting.modules.xero.target.account', 'Xero revenue account') }
      ],
      defaultKindId: 'item',
      kindForMapping: (mapping) =>
        // Unrecognised stored kinds render as item so the row is visibly
        // invalid against the item catalog instead of crashing the screen;
        // the server rejects such rows at save time.
        readXeroServiceTargetKind(mapping.metadata ?? null) ?? 'item',
      optionIdForMapping: (mapping) =>
        toOptionId(
          readXeroServiceTargetKind(mapping.metadata ?? null) ?? 'item',
          mapping.external_entity_id
        ),
      // Items are one-to-one; revenue accounts are shareable (shared mapping policy).
      isExclusiveKind: (kindId) => !xeroKindIsShareable(kindId),
      invalidNotice: translate(
        t,
        'integrations.accounting.modules.xero.itemsServices.invalidNotice',
        'This mapping no longer matches a usable record in the connected Xero organisation. Pick a valid Xero item, or explicitly switch it to a Xero revenue account — it will not convert automatically.'
      )
    },
    elements: {
      addButton: 'add-xero-live-item-mapping-button',
      table: 'xero-live-item-mappings-table',
      dialog: 'xero-live-item-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-live-item-mapping-dialog',
      editMenuPrefix: 'edit-xero-live-item-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-live-item-mapping-menu-item-'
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
        loadExternalEntities: (currentContext) => loadItemOrAccountOptions(currentContext, t),
        mapAlga: (service) => ({
          id: service.service_id,
          name: serviceOptionName(t, service),
          code: service.sku ?? undefined,
          baseName: service.service_name
        })
      });
    },
    create(context, input) {
      const { kind, code } = parseOptionId(input.externalEntityId);
      return createMapping({
        context,
        input: {
          ...input,
          externalEntityId: code,
          metadata: { ...(input.metadata ?? {}), [XERO_TARGET_KIND_METADATA_KEY]: kind }
        },
        algaEntityType: 'service'
      });
    },
    update(_context, mappingId, input) {
      const { kind, code } = parseOptionId(input.externalEntityId);
      return updateMapping(mappingId, {
        ...input,
        externalEntityId: code,
        // The kind chosen in the picker is authoritative; it overrides any
        // stale xeroTargetKind carried over in the metadata JSON editor.
        metadata: { ...(input.metadata ?? {}), [XERO_TARGET_KIND_METADATA_KEY]: kind }
      });
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    },
    createMany(context, inputs) {
      return createManyMappings({
        context,
        inputs,
        algaEntityType: 'service',
        t,
        // Each row's kind comes from ITS OWN prefixed option id. A row whose id
        // is unprefixed fails alone; nothing is ever persisted untyped.
        prepare: (input) => {
          const { kind, code } = parseOptionId(input.externalEntityId);
          return {
            ...input,
            externalEntityId: code,
            metadata: { ...(input.metadata ?? {}), [XERO_TARGET_KIND_METADATA_KEY]: kind }
          };
        }
      });
    }
  };
}

function createDiscountModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  const withTargetKind = <T extends { externalEntityId: string; metadata?: Record<string, unknown> | null }>(input: T): T => {
    const { kind, code } = parseOptionId(input.externalEntityId);
    return {
      ...input,
      externalEntityId: code,
      metadata: { ...(input.metadata ?? {}), [XERO_TARGET_KIND_METADATA_KEY]: kind }
    };
  };
  return {
    id: 'xero-live-discount-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
    externalEntityType: 'Item',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xero.discounts.description',
        'Choose where automatic contract discounts post in Xero. Discount lines have no Alga service, so they need their own Xero item or revenue account.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xero.discounts.addButton', 'Add discount mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
      externalColumn: translate(t, 'integrations.accounting.modules.xero.discounts.externalColumn', 'Xero target'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xero.discounts.addTitle', 'Add live Xero discount mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xero.discounts.editTitle', 'Edit live Xero discount mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.discount', 'Alga discount'),
        externalField: translate(t, 'integrations.accounting.modules.xero.discounts.externalColumn', 'Xero target'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xero.discounts.helpText',
          'Pick the Xero item or revenue account that discount lines should be exported as.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xero.discounts.deleteTitle', 'Delete discount mapping'),
        message: (names) => deleteDiscountMappingMessage(t, names)
      }
    },
    externalTarget: {
      label: translate(t, 'integrations.accounting.modules.xero.target.label', 'Map to'),
      kinds: [
        { id: 'item', label: translate(t, 'integrations.accounting.modules.xero.target.item', 'Xero item') },
        { id: 'account', label: translate(t, 'integrations.accounting.modules.xero.target.account', 'Xero revenue account') }
      ],
      defaultKindId: 'item',
      kindForMapping: (mapping) => readXeroServiceTargetKind(mapping.metadata ?? null) ?? 'item',
      optionIdForMapping: (mapping) =>
        toOptionId(readXeroServiceTargetKind(mapping.metadata ?? null) ?? 'item', mapping.external_entity_id),
      // Items are one-to-one; revenue accounts are shareable (shared mapping policy).
      isExclusiveKind: (kindId) => !xeroKindIsShareable(kindId),
      invalidNotice: translate(
        t,
        'integrations.accounting.modules.xero.discounts.invalidNotice',
        'This mapping no longer matches a usable record in the connected Xero organisation. Pick a valid Xero item or revenue account.'
      )
    },
    elements: {
      addButton: 'add-xero-live-discount-mapping-button',
      table: 'xero-live-discount-mappings-table',
      dialog: 'xero-live-discount-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-live-discount-mapping-dialog',
      editMenuPrefix: 'edit-xero-live-discount-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-live-discount-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<DiscountOption>({
        context,
        algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE,
        loadAlgaEntities: async () => discountOptions(t),
        loadExternalEntities: (currentContext) => loadItemOrAccountOptions(currentContext, t),
        mapAlga: (discount) => discount
      });
    },
    create(context, input) {
      return createMapping({ context, input: withTargetKind(input), algaEntityType: DISCOUNT_MAPPING_ENTITY_TYPE });
    },
    update(_context, mappingId, input) {
      return updateMapping(mappingId, withTargetKind(input));
    },
    async remove(_context, mappingId) {
      throwIfActionError(await deleteExternalEntityMapping(mappingId));
    }
  };
}

function mapTaxRegionToOption(region: ITaxRegion): AccountingMappingEntityOption {
  const displayName = region.region_name ?? region.region_code;
  return {
    id: region.region_code,
    name: displayName,
    active: Boolean(region.is_active),
    code: region.region_code,
    baseName: displayName
  };
}

function createTaxCodeModule(tabLabel: string, t?: ModuleTranslate): AccountingMappingModule {
  return {
    id: 'xero-live-tax-code-mappings',
    adapterType: ADAPTER_TYPE,
    algaEntityType: 'tax_code',
    externalEntityType: 'TaxRate',
    labels: {
      tab: tabLabel,
      description: translate(
        t,
        'integrations.accounting.modules.xero.taxCodes.description',
        'Map Alga tax regions to Xero tax types from the default connected Xero organisation.'
      ),
      addButton: translate(t, 'integrations.accounting.modules.xero.taxCodes.addButton', 'Add tax code mapping'),
      algaColumn: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
      externalColumn: translate(t, 'integrations.accounting.modules.xero.taxCodes.externalColumn', 'Xero tax type'),
      dialog: {
        addTitle: translate(t, 'integrations.accounting.modules.xero.taxCodes.addTitle', 'Add live Xero tax mapping'),
        editTitle: translate(t, 'integrations.accounting.modules.xero.taxCodes.editTitle', 'Edit live Xero tax mapping'),
        algaField: translate(t, 'integrations.accounting.modules.alga.taxRegion', 'Alga tax region'),
        externalField: translate(t, 'integrations.accounting.modules.xero.taxCodes.externalColumn', 'Xero tax type'),
        helpText: translate(
          t,
          'integrations.accounting.modules.xero.taxCodes.helpText',
          'Select the Xero tax type that should be exported for this Alga tax region.'
        )
      },
      deleteConfirmation: {
        title: translate(t, 'integrations.accounting.modules.xero.taxCodes.deleteTitle', 'Delete tax code mapping'),
        message: (names) => deleteMappingMessage(t, names)
      }
    },
    metadata: {
      enableJsonEditor: true
    },
    unmappedActiveWarning: {
      alertId: 'xero-live-tax-code-unmapped-warning',
      title: (count) =>
        translate(
          t,
          'integrations.accounting.modules.xero.taxCodes.unmappedWarningTitle',
          '{{count}} active tax region(s) not mapped to Xero',
          { count }
        ),
      description: (regions) =>
        translate(
          t,
          'integrations.accounting.modules.xero.taxCodes.unmappedWarningDescription',
          'Active tax regions without a Xero tax type mapping: {{regions}}. Draft and finalized Xero invoice exports referencing these regions will fail validation until mapped.',
          {
            regions: regions.map((region) => formatTaxRegionDisplayLabel(region.id, region.name)).join(', ')
          }
        ),
      actionLabel: translate(
        t,
        'integrations.accounting.modules.xero.taxCodes.unmappedWarningAction',
        'Map missing tax regions'
      ),
      tabBadge: (count) =>
        translate(
          t,
          'integrations.accounting.modules.xero.taxCodes.unmappedTabBadge',
          '{{count}} unmapped',
          { count }
        ),
      summaryAlertId: 'xero-mapping-unmapped-tax-regions-summary',
      summaryDescription: (count) =>
        translate(
          t,
          'integrations.accounting.modules.xero.taxCodes.unmappedTabSummary',
          '{{count}} active Alga tax region(s) are not mapped to Xero. Draft and finalized invoice exports referencing them will fail validation until mapped.',
          { count }
        ),
      summaryActionLabel: translate(
        t,
        'integrations.accounting.modules.xero.taxCodes.unmappedWarningAction',
        'Map missing tax regions'
      ),
      async loadSummary(context) {
        const externalRealmId = context.realmId ?? null;
        const [mappingsResult, regionsResult] = await Promise.all([
          getExternalEntityMappings({
            integrationType: ADAPTER_TYPE,
            algaEntityType: 'tax_code',
            externalRealmId
          }),
          getTaxRegions()
        ]);
        throwIfActionError(mappingsResult);
        throwIfActionError(regionsResult);
        const mappings = Array.isArray(mappingsResult) ? (mappingsResult as ExternalEntityMapping[]) : [];
        const regions = Array.isArray(regionsResult) ? (regionsResult as ITaxRegion[]) : [];
        return {
          mappings,
          algaEntities: regions.map(mapTaxRegionToOption)
        };
      }
    },
    elements: {
      addButton: 'add-xero-live-taxcode-mapping-button',
      table: 'xero-live-taxcode-mappings-table',
      dialog: 'xero-live-taxcode-mapping-dialog',
      deleteDialogPrefix: 'confirm-delete-xero-live-taxcode-mapping-dialog',
      editMenuPrefix: 'edit-xero-live-taxcode-mapping-menu-item-',
      deleteMenuPrefix: 'delete-xero-live-taxcode-mapping-menu-item-'
    },
    load(context) {
      return loadMappings<ITaxRegion>({
        context,
        algaEntityType: 'tax_code',
        loadAlgaEntities: getTaxRegions,
        loadExternalEntities: async (currentContext) => {
          const taxRatesResult = await getXeroTaxRates(currentContext.connectionId ?? null);
          throwIfActionError(taxRatesResult);
          const taxRates = taxRatesResult as Array<{ id: string; name: string; taxType?: string }>;
          return taxRates.map((taxRate) => ({
            id: taxRate.taxType ?? taxRate.id,
            name: taxRate.taxType ? `${taxRate.name} (${taxRate.taxType})` : taxRate.name
          }));
        },
        mapAlga: mapTaxRegionToOption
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

// LEVERAGE: pattern bulk-create-many — duplicated in qboLiveMappingModules; wants a shared provider-agnostic helper.
/**
 * One-request bulk create. Rows that cannot be prepared (e.g. an unprefixed
 * Xero option id) are reported as failed locally and never sent; the rest go in
 * a single server call that isolates each row.
 */
async function createManyMappings({
  context,
  inputs,
  algaEntityType,
  prepare,
  t
}: {
  context: AccountingMappingContext;
  inputs: AccountingMappingBulkCreateInput[];
  algaEntityType: string;
  prepare: (input: AccountingMappingBulkCreateInput) => AccountingMappingBulkCreateInput;
  t?: ModuleTranslate;
}): Promise<AccountingMappingBulkCreateResult[]> {
  const outcomes = new Map<string, AccountingMappingBulkCreateResult>();
  const payloads: CreateMappingData[] = [];

  for (const input of inputs) {
    try {
      const prepared = prepare(input);
      payloads.push({
        integration_type: ADAPTER_TYPE,
        alga_entity_type: algaEntityType,
        alga_entity_id: prepared.algaEntityId,
        external_entity_id: prepared.externalEntityId,
        external_realm_id: context.realmId ?? null,
        metadata: prepared.metadata ?? null
      });
    } catch (error) {
      outcomes.set(input.algaEntityId, {
        algaEntityId: input.algaEntityId,
        ok: false,
        error: getErrorMessage(error)
      });
    }
  }

  if (payloads.length > 0) {
    const response = await createExternalEntityMappings(payloads);
    // Only a permission failure comes back as a non-array.
    throwIfActionError(response);
    for (const row of response as Array<{
      alga_entity_id: string;
      ok: boolean;
      mapping?: ExternalEntityMapping;
      error?: string;
    }>) {
      outcomes.set(row.alga_entity_id, {
        algaEntityId: row.alga_entity_id,
        ok: row.ok,
        mapping: row.mapping,
        error: row.error
      });
    }
  }

  return inputs.map(
    (input) =>
      outcomes.get(input.algaEntityId) ?? {
        algaEntityId: input.algaEntityId,
        ok: false,
        error: translate(t, 'integrations.accounting.bulk.status.noResult', 'No result was returned for this row.')
      }
  );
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
