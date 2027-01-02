'use server';

import logger from '@alga-psa/core/logger';
import { BILLING_PROFILE_ENTITY_TYPE } from '@alga-psa/shared/billingClients/billingProfileExternalMapping';
import { findPaymentTerm, listPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { paymentTermIdSchema } from '@alga-psa/shared/billingClients/paymentTermRules';
import { quickBooksTermRule, fileTermRule, paymentRuleCompatibility, type QuickBooksTermFields } from '@alga-psa/shared/billingClients/paymentTermMapping';
import {
  auditLog,
  ACCOUNTING_EXPORT_INVOICE_CANCELLED,
  ACCOUNTING_EXPORT_INVOICE_NOT_FOUND,
  createTenantKnex,
  lockInvoiceForExternalSync,
  lockInvoicesForExternalSync,
  tenantDb,
  withTransaction,
  writeAccountingAudit,
  lockQboItemTargets,
} from '@alga-psa/db';
import type { AccountingAuditProvider } from '@alga-psa/db';
import { localizeActionError, withAuth } from '@alga-psa/auth';
import { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IUserWithRoles } from '@alga-psa/types';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildExternalMappingChangedPublishParams,
  type TenantExternalEntityMappingRow,
} from '../lib/externalMappingWorkflowEvents';
import {
  actionError,
  getActionErrorMessageKey,
  isActionMessageError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  duplicateMappingError,
  duplicateTargetError,
  mapUniqueViolation,
} from '../lib/externalMappingUniqueViolation';
import { getStoredQboCredentialsMap, QboClientService } from '../lib/qbo/qboClientService';
import { isQboAutomatedSalesTaxEnabled } from '../lib/qbo/qboTaxSettings';
import { QBO_AST_PSEUDO_TAX_CODES } from '../lib/qbo/types';
import { getStoredXeroConnections, XeroClientService } from '../lib/xero/xeroClientService';
import {
  normalizeXeroConnectionSelection,
  resolveXeroRealmAliasIds,
} from '../lib/xero/xeroRealmIdentity';
import {
  readXeroServiceTargetKind,
  XERO_SALES_ACCOUNT_TYPES,
  XERO_TARGET_KIND_METADATA_KEY,
} from '../lib/xero/xeroServiceMappingTarget';
import {
  AUTOMATIC_DISCOUNT_MAPPING_ID,
  DISCOUNT_MAPPING_ENTITY_TYPE,
  PROVIDER_TAX_MAPPING_ID,
  isSharedMappingTarget,
} from '@alga-psa/types';

const MAPPING_CACHE_TTL_MS = 30_000;

type ExternalMappingActionError = ActionMessageError | ActionPermissionError;

class ExpectedExternalMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectedExternalMappingError';
  }
}

/**
 * A mapping conflict found by a pre-write check, carrying the user-facing
 * error (message + i18n key) the 23505 translation would have produced.
 */
class MappingConflictError extends Error {
  constructor(readonly conflict: ActionMessageError) {
    super('External mapping conflict');
    this.name = 'MappingConflictError';
  }
}

type MappingCacheEntry = {
  value: ExternalEntityMapping[];
  expiresAt: number;
};

const mappingCache = new Map<string, MappingCacheEntry>();

export interface ExternalEntityMapping {
  id: string;
  tenant: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id?: string | null;
  sync_status?: 'synced' | 'pending' | 'error' | 'manual_link' | 'unlinked' | null;
  last_synced_at?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  deleted_at?: string | null;
}

interface GetMappingsParams {
  /** Required: the integration (e.g. 'quickbooks_online', 'xero') to read. */
  integrationType?: string;
  /** Required: the local entity type (e.g. 'service', 'tax_region') to read. */
  algaEntityType?: string;
  /**
   * Required key: the realm / Xero tenant scope. Pass null for mappings that
   * are not realm-bound (CSV-style integrations). Leaving it undefined is a
   * scope error — a read may never span realms.
   */
  externalRealmId?: string | null;
  algaEntityId?: string;
  externalEntityId?: string;
}

/** Columns returned to callers — the full ExternalEntityMapping DTO, named so
 * the read never widens silently with the table. */
const MAPPING_COLUMNS = [
  'id',
  'tenant',
  'integration_type',
  'alga_entity_type',
  'alga_entity_id',
  'external_entity_id',
  'external_realm_id',
  'sync_status',
  'last_synced_at',
  'metadata',
  'created_at',
  'updated_at'
] as const;

/**
 * Browser-facing create contract. Notably does NOT carry `sync_status`: the
 * persisted state is derived server-side (`manual_link`) so a caller cannot
 * mint a mapping that downstream consumers read as synced by an automated
 * workflow that never ran.
 */
export interface CreateMappingData {
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateMappingData {
  alga_entity_id?: string;
  external_entity_id?: string;
  metadata?: Record<string, unknown> | null;
}

/** Entity types exposed by the generic catalog-mapping UI. */
const CATALOG_ENTITY_TYPES = new Set([
  'service',
  'service_category',
  'tax_code',
  'payment_term',
  'client',
  DISCOUNT_MAPPING_ENTITY_TYPE,
]);

/**
 * Entity types accepted by the mutation actions. Invoice mappings are also
 * written by onboarding/reconciliation callers through this shared action, so
 * they remain supported here under the invoice-row lock; billing-profile
 * (QuickBooks sub-customer) mappings are written by the reconciliation wizard
 * through the same retarget path as client mappings. The catalog UI does not
 * expose either, and payment/credit mappings remain rejected.
 */
const MUTABLE_MAPPING_ENTITY_TYPES = new Set([
  ...CATALOG_ENTITY_TYPES,
  'invoice',
  BILLING_PROFILE_ENTITY_TYPE,
]);

/** Realms are meaningful for these providers and must name a connected realm. */
const REALM_BASED_INTEGRATION_TYPES = new Set(['quickbooks_online', 'xero']);

/** CSV providers export to a file, not a connected realm. */
const CSV_INTEGRATION_TYPES = new Set(['quickbooks_csv', 'xero_csv', 'quickbooks_desktop']);

const KNOWN_INTEGRATION_TYPES = new Set([
  ...REALM_BASED_INTEGRATION_TYPES,
  ...CSV_INTEGRATION_TYPES,
]);

function cloneMapping(mapping: ExternalEntityMapping): ExternalEntityMapping {
  return {
    ...mapping,
    metadata:
      mapping.metadata && typeof mapping.metadata === 'object'
        ? { ...mapping.metadata }
        : mapping.metadata ?? null,
  };
}

function buildCacheKey(tenantId: string, params: GetMappingsParams): string {
  const realmSegment =
    params.externalRealmId === undefined
      ? '~'
      : params.externalRealmId === null || params.externalRealmId === ''
        ? 'null'
        : params.externalRealmId;

  return [
    tenantId,
    params.integrationType ?? '*',
    params.algaEntityType ?? '*',
    realmSegment,
    params.algaEntityId ?? '*',
    params.externalEntityId ?? '*',
  ].join('|');
}

function getCachedMappings(cacheKey: string): ExternalEntityMapping[] | null {
  const entry = mappingCache.get(cacheKey);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    mappingCache.delete(cacheKey);
    return null;
  }
  return entry.value.map(cloneMapping);
}

function setCachedMappings(cacheKey: string, mappings: ExternalEntityMapping[]): void {
  mappingCache.set(cacheKey, {
    value: mappings.map(cloneMapping),
    expiresAt: Date.now() + MAPPING_CACHE_TTL_MS,
  });
}

function invalidateTenantMappingCache(tenantId: string): void {
  const prefix = `${tenantId}|`;
  for (const key of mappingCache.keys()) {
    if (key.startsWith(prefix)) {
      mappingCache.delete(key);
    }
  }
}

// ─── Server-side validation ──────────────────────────────────────────────────

/** Local entity must exist and belong to the current tenant. */
async function assertLocalEntityOwnership(
  trx: Knex.Transaction,
  tenant: string,
  entityType: string,
  entityId: string
): Promise<void> {
  const db = tenantDb(trx, tenant);

  switch (entityType) {
    case 'service': {
      const row = await db.table('service_catalog').where({ service_id: entityId }).first('service_id');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map service ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    case 'service_category': {
      const row = await db.table('service_categories').where({ category_id: entityId }).first('category_id');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map service category ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    case 'tax_code': {
      if (entityId === PROVIDER_TAX_MAPPING_ID) {
        return;
      }
      const row = await db.table('tax_regions').where({ region_code: entityId }).first('region_code');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map tax region ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    case 'payment_term': {
      if (!(await findPaymentTerm(trx, tenant, entityId))) {
        throw new ExpectedExternalMappingError(
          `Cannot map payment term ${entityId}: unknown payment term.`
        );
      }
      return;
    }
    case DISCOUNT_MAPPING_ENTITY_TYPE: {
      if (entityId !== AUTOMATIC_DISCOUNT_MAPPING_ID) {
        throw new ExpectedExternalMappingError(
          `Cannot map discount ${entityId}: unknown discount.`
        );
      }
      return;
    }
    case 'client': {
      const row = await db.table('clients').where({ client_id: entityId }).first('client_id');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map client ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    case BILLING_PROFILE_ENTITY_TYPE: {
      const row = await db
        .table('client_billing_profiles')
        .where({ billing_profile_id: entityId })
        .first('billing_profile_id');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map billing profile ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    case 'invoice': {
      const row = await db.table('invoices').where({ invoice_id: entityId }).first('invoice_id');
      if (!row) {
        throw new ExpectedExternalMappingError(
          `Cannot map invoice ${entityId}: it does not exist for this tenant.`
        );
      }
      return;
    }
    default:
      throw new ExpectedExternalMappingError(
        `Mapping entity type ${entityType} is not managed by the mapping screen.`
      );
  }
}

/**
 * The realm is server-validated rather than accepted verbatim: a realm-based
 * provider may only write against a connected realm, and CSV providers only
 * write realm-less rows.
 */
async function assertRealmAllowed(
  tenant: string,
  integrationType: string,
  realm: string | null | undefined
): Promise<void> {
  const normalizedRealm = realm && realm.trim() !== '' ? realm.trim() : null;

  if (CSV_INTEGRATION_TYPES.has(integrationType)) {
    if (normalizedRealm !== null) {
      throw new ExpectedExternalMappingError(
        `Provider ${integrationType} exports to a file, not a connected realm; a realm cannot be set.`
      );
    }
    return;
  }

  if (!REALM_BASED_INTEGRATION_TYPES.has(integrationType)) {
    throw new ExpectedExternalMappingError(
      `Unknown accounting provider ${integrationType}.`
    );
  }

  if (!normalizedRealm) {
    throw new ExpectedExternalMappingError(
      `Provider ${integrationType} requires a connected realm; none was provided.`
    );
  }

  if (integrationType === 'quickbooks_online') {
    const credentialsMap = await getStoredQboCredentialsMap(tenant);
    if (!(normalizedRealm in credentialsMap)) {
      throw new ExpectedExternalMappingError(
        `Realm ${normalizedRealm} is not a connected QuickBooks Online company for this tenant.`
      );
    }
    return;
  }

  if (integrationType === 'xero') {
    const connections = await getStoredXeroConnections(tenant);
    const isConnectionKey = Object.prototype.hasOwnProperty.call(connections, normalizedRealm);
    const isXeroTenant = Object.values(connections).some(
      (connection) => connection.xeroTenantId === normalizedRealm
    );
    if (!isConnectionKey && !isXeroTenant) {
      throw new ExpectedExternalMappingError(
        `Realm ${normalizedRealm} is not a connected Xero organisation for this tenant.`
      );
    }
    return;
  }
}

function assertCatalogEntityType(entityType: string): void {
  if (!CATALOG_ENTITY_TYPES.has(entityType)) {
    throw new ExpectedExternalMappingError(
      `Mapping entity type ${entityType} is managed by the accounting sync workflow and cannot be edited here.`
    );
  }
}

function assertMutableMappingEntityType(entityType: string): void {
  if (!MUTABLE_MAPPING_ENTITY_TYPES.has(entityType)) {
    throw new ExpectedExternalMappingError(
      `Mapping entity type ${entityType} is managed by the accounting sync workflow and cannot be edited here.`
    );
  }
}

function assertKnownIntegrationType(integrationType: string): void {
  if (!KNOWN_INTEGRATION_TYPES.has(integrationType)) {
    throw new ExpectedExternalMappingError(`Unknown accounting provider ${integrationType}.`);
  }
}

/** QBO entity type an external mapping of the given local entity type must name. */
const QBO_REMOTE_ENTITY_TYPE: Record<string, string> = {
  service: 'Item',
  service_category: 'Item',
  tax_code: 'TaxCode',
  payment_term: 'Term',
  client: 'Customer',
  // A separately-billing profile is a QuickBooks sub-customer: still a Customer
  // record, so existence is proven by the same read-by-id.
  [BILLING_PROFILE_ENTITY_TYPE]: 'Customer',
  invoice: 'Invoice',
  [DISCOUNT_MAPPING_ENTITY_TYPE]: 'Item',
};

/**
 * Entity types whose Item existence checks a bulk save batches up front.
 * `service_category` also names an Item but keeps the read-by-id: the bulk
 * screen never sends it, and category results from queries are unchecked.
 */
function isQboBatchedItemType(algaEntityType: string): boolean {
  return algaEntityType === 'service' || algaEntityType === DISCOUNT_MAPPING_ENTITY_TYPE;
}

/** Ids per item query. `query()` is a GET, so URL length is the practical limit. */
const QBO_ITEM_QUERY_CHUNK_SIZE = 200;

/**
 * Xero record kind a catalog mapping of the given local entity type must name.
 * Only the entity types the live Xero mapping screen can produce are listed;
 * the stored external id is the human-facing code the exporter consumes
 * (`service` → Xero Item Code / `itemCode`, `tax_code` → Xero `TaxType`), which
 * is why validation matches on code rather than record id. Anything not listed
 * has no Xero counterpart on this surface and is rejected fail-closed.
 *
 * A `service` mapping resolves to two possible catalogs: the default is a Xero
 * Item, but a mapping whose metadata carries `xeroTargetKind: 'account'` names
 * a revenue account for account-code-only invoice lines instead. The kind is
 * explicit metadata, never inferred — an Item Code and an Account Code can
 * hold identical strings.
 */
type XeroCatalogKind = 'item' | 'taxRate' | 'account';
const XERO_CATALOG_KIND: Record<string, XeroCatalogKind> = {
  service: 'item',
  tax_code: 'taxRate',
  [DISCOUNT_MAPPING_ENTITY_TYPE]: 'item',
};

/** Entity types whose Xero target may be an Item or a revenue Account. */
const XERO_ITEM_OR_ACCOUNT_ENTITY_TYPES = new Set(['service', DISCOUNT_MAPPING_ENTITY_TYPE]);

/** A Xero catalog record in DELETED/ARCHIVED state is treated as non-existent. */
function isXeroRecordUsable(status: string | undefined): boolean {
  if (!status) return true;
  const normalized = status.toUpperCase();
  return normalized !== 'DELETED' && normalized !== 'ARCHIVED';
}

/**
 * Per-call provider lookups behind the remote-existence checks. The single
 * create/update paths use a fresh instance per call (always a live fetch). The
 * bulk action shares ONE instance across a batch so each provider client and
 * each Xero catalog (per realm and kind) is fetched at most once per request
 * instead of once per row — Xero rate-limits at 60 calls/minute/org.
 * Rejections are memoised too: a failing catalog fails its rows without
 * being re-hit once per row.
 *
 * QuickBooks items are looked up in batched queries before any row transaction
 * opens (`prefetchQboItems`), so the in-transaction check holds its item lock
 * without waiting on Intuit.
 */
interface RemoteCatalogs {
  qboClient(tenant: string, realm: string): Promise<QboClientService>;
  /** Looks up the ids and remembers each outcome, failures included. Never rejects. */
  prefetchQboItems(tenant: string, realm: string, ids: string[]): Promise<void>;
  /** The prefetched outcome, or a live read-by-id for an id that was not prefetched. */
  qboItemExists(tenant: string, realm: string, id: string): Promise<boolean>;
  qboAstEnabled(tenant: string, realm: string): Promise<boolean>;
  xeroList(
    tenant: string,
    realm: string,
    kind: 'item' | 'account' | 'tax_rate'
  ): Promise<any[]>;
}

async function paymentMappingMetadata(
  trx: Knex.Transaction, tenant: string, id: string, adapter: string, external: string,
  realm: string | null, metadata?: Record<string, unknown> | null, catalogs = createRemoteCatalogs(),
) {
  const term = await findPaymentTerm(trx, tenant, id);
  if (!term) throw new ExpectedExternalMappingError('Choose a payment term that exists for this tenant.');
  const remote = adapter === 'quickbooks_online'
    ? realm && quickBooksTermRule(await (await catalogs.qboClient(tenant, realm)).read<QuickBooksTermFields>('Term', external))
    : fileTermRule(external, term.rule);
  if (!external.trim() || paymentTermIdSchema.safeParse(external.trim()).success || paymentRuleCompatibility(term.rule, remote) === 'none') {
    throw new MappingConflictError(actionError(
      'The mapped term has a different or unknown rule. Only the due date will be exported. Check that the rules match, then save the mapping again.',
      'features/billing:namedTerms.incompatible',
    ));
  }
  return { ...metadata, paymentTermRule: term.rule };
}

function createRemoteCatalogs(memoize = false): RemoteCatalogs {
  const memo = new Map<string, Promise<any>>();
  const once = <T,>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!memoize) return load();
    let hit = memo.get(key);
    if (!hit) {
      hit = load();
      memo.set(key, hit);
    }
    return hit;
  };
  const qboClient = (tenant: string, realm: string) =>
    once(JSON.stringify(['qbo', tenant, realm]), () => QboClientService.create(tenant, realm));
  const qboItems = new Map<string, { exists: boolean } | { error: unknown }>();
  const qboItemKey = (tenant: string, realm: string, id: string) =>
    JSON.stringify([tenant, realm, id]);
  return {
    qboClient,
    prefetchQboItems: async (tenant, realm, ids) => {
      const queryable: string[] = [];
      for (const id of new Set(ids)) {
        // Only numeric ids reach the query text: anything else cannot name an
        // item, and could rewrite the query or fail its whole chunk.
        if (/^\d+$/.test(id)) queryable.push(id);
        else qboItems.set(qboItemKey(tenant, realm, id), { exists: false });
      }

      let failure: { error: unknown } | undefined;
      for (let start = 0; start < queryable.length; start += QBO_ITEM_QUERY_CHUNK_SIZE) {
        const chunk = queryable.slice(start, start + QBO_ITEM_QUERY_CHUNK_SIZE);
        let found = new Set<string>();
        if (!failure) {
          try {
            const client = await qboClient(tenant, realm);
            // Queries return active items only unless asked otherwise (a
            // read-by-id finds inactive ones), and 100 rows unless asked for more.
            const items = await client.query<{ Id: string }>(
              `SELECT Id FROM Item WHERE Id IN (${chunk.map((id) => `'${id}'`).join(', ')}) ` +
                'AND Active IN (true, false) MAXRESULTS 1000'
            );
            found = new Set(items.map((item) => String(item.Id)));
          } catch (error: unknown) {
            failure = { error };
          }
        }
        for (const id of chunk) {
          qboItems.set(qboItemKey(tenant, realm, id), failure ?? { exists: found.has(id) });
        }
      }
    },
    qboItemExists: async (tenant, realm, id) => {
      const outcome = qboItems.get(qboItemKey(tenant, realm, id));
      if (!outcome) {
        const client = await qboClient(tenant, realm);
        return Boolean(await client.read<unknown>('Item', id));
      }
      if ('error' in outcome) throw outcome.error;
      return outcome.exists;
    },
    qboAstEnabled: (tenant, realm) =>
      once(JSON.stringify(['qbo-ast', tenant, realm]), async () => {
        const { knex } = await createTenantKnex();
        return isQboAutomatedSalesTaxEnabled(knex, tenant, realm);
      }),
    xeroList: (tenant, realm, kind) =>
      once(JSON.stringify(['xero', tenant, realm, kind]), async () => {
        const client = await XeroClientService.create(tenant, realm);
        if (kind === 'item') return client.listItems();
        if (kind === 'account') return client.listAccounts();
        return client.listTaxRates();
      }),
  };
}

/**
 * Fail-closed remote check for a manually-linked QuickBooks mapping: the
 * external id must resolve to a live entity of the expected type in the
 * connected company, or the link is rejected.
 */
async function assertQboRemoteEntityExists(
  tenant: string,
  algaEntityType: string,
  externalEntityId: string,
  realm: string,
  catalogs: RemoteCatalogs
): Promise<void> {
  const remoteType = QBO_REMOTE_ENTITY_TYPE[algaEntityType];
  if (!remoteType) {
    throw new ExpectedExternalMappingError(
      `Mapping entity type ${algaEntityType} is not managed by the mapping screen.`
    );
  }

  // The pseudo codes are not readable TaxCode records (`GET /taxcode/NON`
  // 404s), so the realm's AST setting proves them instead of a read-by-id.
  if (algaEntityType === 'tax_code' && QBO_AST_PSEUDO_TAX_CODES.has(externalEntityId)) {
    if (!(await catalogs.qboAstEnabled(tenant, realm))) {
      throw new ExpectedExternalMappingError(
        `QuickBooks tax code ${externalEntityId} is only accepted when "QuickBooks calculates sales tax" is enabled for this company. Turn it on for this QuickBooks company, or map the region to a tax code from the company's own tax-code list.`
      );
    }
    return;
  }

  const exists = isQboBatchedItemType(algaEntityType)
    ? await catalogs.qboItemExists(tenant, realm, externalEntityId)
    : Boolean(
        await (await catalogs.qboClient(tenant, realm)).read<unknown>(remoteType, externalEntityId)
      );
  if (!exists) {
    throw new ExpectedExternalMappingError(
      `QuickBooks ${remoteType} ${externalEntityId} does not exist in the connected company.`
    );
  }
}

/**
 * Fail-closed remote check for a Xero catalog mapping. Xero exposes no
 * GET-by-code endpoint for Items or Tax Rates, so existence is proven by
 * listing the connected organisation's catalog and matching the stored code
 * (or, for callers that stored the raw record id, the record id) against a
 * usable — not DELETED/ARCHIVED — record. An unknown, stale, or archived id is
 * rejected before the mapping is persisted.
 */
async function assertXeroRemoteEntityExists(
  tenant: string,
  algaEntityType: string,
  externalEntityId: string,
  realm: string,
  metadata: Record<string, unknown> | null | undefined,
  catalogs: RemoteCatalogs
): Promise<void> {
  let kind = XERO_CATALOG_KIND[algaEntityType];
  if (!kind) {
    throw new ExpectedExternalMappingError(
      `Mapping entity type ${algaEntityType} is not managed by the Xero mapping screen.`
    );
  }

  if (XERO_ITEM_OR_ACCOUNT_ENTITY_TYPES.has(algaEntityType)) {
    // The declared target kind decides which catalog proves existence. It is
    // read from explicit metadata only — a present-but-unrecognised value is
    // rejected rather than defaulted, so garbage can never save as item mode.
    const targetKind = readXeroServiceTargetKind(metadata);
    if (targetKind === null) {
      throw new ExpectedExternalMappingError(
        'Xero service mappings must declare xeroTargetKind as "item" or "account".'
      );
    }
    kind = targetKind === 'account' ? 'account' : 'item';
  }

  const wanted = externalEntityId.trim();

  if (kind === 'item') {
    const items = await catalogs.xeroList(tenant, realm, 'item');
    const match = items.find(
      (item) => (item.code ?? '').trim() === wanted || (item.itemId ?? '').trim() === wanted
    );
    if (!match || !isXeroRecordUsable(match.status)) {
      throw new ExpectedExternalMappingError(
        `Xero item ${externalEntityId} does not exist in the connected organisation.`
      );
    }
    return;
  }

  if (kind === 'account') {
    // Account mode sends the stored value as the invoice line AccountCode, so
    // existence is proven by account Code only — an AccountID or display name
    // would export verbatim and be rejected by Xero on every line.
    if (!wanted) {
      throw new ExpectedExternalMappingError('Xero account mappings require an account code.');
    }
    const accounts = await catalogs.xeroList(tenant, realm, 'account');
    const match = accounts.find((account) => (account.code ?? '').trim() === wanted);
    if (!match) {
      throw new ExpectedExternalMappingError(
        `Xero account code ${externalEntityId} does not exist in the connected organisation. ` +
          'Select the account by its code, not its display name.'
      );
    }
    if (!isXeroRecordUsable(match.status)) {
      throw new ExpectedExternalMappingError(
        `Xero account ${externalEntityId} is archived or deleted in the connected organisation.`
      );
    }
    const accountType = (match.type ?? '').toUpperCase();
    if (!XERO_SALES_ACCOUNT_TYPES.has(accountType)) {
      throw new ExpectedExternalMappingError(
        `Xero account ${externalEntityId} (type ${match.type ?? 'unknown'}) is not a revenue account ` +
          'Xero accepts on sales invoice lines.'
      );
    }
    return;
  }

  const rates = await catalogs.xeroList(tenant, realm, 'tax_rate');
  const match = rates.find(
    (rate) => (rate.taxType ?? '').trim() === wanted || (rate.taxRateId ?? '').trim() === wanted
  );
  if (!match || !isXeroRecordUsable(match.status)) {
    throw new ExpectedExternalMappingError(
      `Xero tax rate ${externalEntityId} does not exist in the connected organisation.`
    );
  }
}

/**
 * Fail-closed remote check for a manually-linked catalog mapping. The external
 * id must resolve to a live entity of the expected type in the connected realm,
 * or the link is rejected before it can become a confused-deputy pointer for a
 * later sync. Provider-specific because the remote catalogs and their id
 * semantics differ (QBO reads a record by id; Xero matches a code against the
 * connected organisation's catalog).
 */
async function assertRemoteEntityExists(
  tenant: string,
  integrationType: string,
  algaEntityType: string,
  externalEntityId: string,
  realm: string,
  metadata?: Record<string, unknown> | null,
  catalogs: RemoteCatalogs = createRemoteCatalogs()
): Promise<void> {
  if (integrationType === 'quickbooks_online') {
    await assertQboRemoteEntityExists(tenant, algaEntityType, externalEntityId, realm, catalogs);
    return;
  }
  if (integrationType === 'xero') {
    await assertXeroRemoteEntityExists(tenant, algaEntityType, externalEntityId, realm, metadata, catalogs);
    return;
  }
}

// ─── Audit ───────────────────────────────────────────────────────────────────

interface MappingAuditParams {
  tenant: string;
  userId?: string;
  operation: 'CREATE' | 'UPDATE' | 'UNLINK';
  mapping: ExternalEntityMapping;
  before?: ExternalEntityMapping | null;
  details?: Record<string, unknown>;
}

/**
 * Audit event for mapping create / retarget / unlink. Routes through the
 * codebase's shared auditLog helper (packages/db/src/lib/auditLog.ts) and never
 * carries OAuth tokens or raw provider payloads.
 */
async function writeMappingAudit(
  trx: Knex.Transaction,
  { tenant, userId, operation, mapping, before, details }: MappingAuditParams
): Promise<void> {
  const realm = mapping.external_realm_id ?? null;
  const changedData: Record<string, unknown> = {
    integration_type: mapping.integration_type,
    alga_entity_type: mapping.alga_entity_type,
    alga_entity_id: mapping.alga_entity_id,
    external_entity_id: mapping.external_entity_id,
    external_realm_id: realm,
    sync_status: mapping.sync_status ?? null,
  };

  if (operation === 'UPDATE' && before) {
    if (before.alga_entity_id !== mapping.alga_entity_id) {
      changedData.alga_entity_id = {
        from: before.alga_entity_id,
        to: mapping.alga_entity_id,
      };
    }
    if (before.external_entity_id !== mapping.external_entity_id) {
      changedData.external_entity_id = {
        from: before.external_entity_id,
        to: mapping.external_entity_id,
      };
    }
  }

  const auditDetails: Record<string, unknown> = {
    actor_type: userId ? 'USER' : 'SYSTEM',
    provider: mapping.integration_type,
    entity_type: mapping.alga_entity_type,
    alga_entity_id: mapping.alga_entity_id,
    external_entity_id: mapping.external_entity_id,
    realm,
    ...(before ? { previous_external_entity_id: before.external_entity_id } : {}),
    ...(before ? { previous_alga_entity_id: before.alga_entity_id } : {}),
    ...(details ?? {}),
  };

  await auditLog(trx, {
    tenant: tenant,
    userId,
    operation,
    tableName: 'tenant_external_entity_mappings',
    recordId: mapping.id,
    changedData,
    details: auditDetails,
  });
}

// ─── Read ────────────────────────────────────────────────────────────────────

function mappingViewPermissionError() {
  return permissionError(
    'Permission denied: You do not have permission to view accounting mappings.',
    'msp/integrations:errors.mappings.viewPermission'
  );
}

export const getMappingPaymentTerms = withAuth(async (user, { tenant }) => {
  const { knex } = await createTenantKnex();
  if (!await hasPermission(user, 'accounting_integrations', 'catalog_read', knex)) {
    return mappingViewPermissionError();
  }
  return listPaymentTerms(knex, tenant, true);
});

export const getExternalEntityMappings = withAuth(async (
  user,
  { tenant },
  params: GetMappingsParams
): Promise<ExternalEntityMapping[] | ExternalMappingActionError> => {
  const { knex } = await createTenantKnex();
  const allowed = await hasPermission(user, 'accounting_integrations', 'catalog_read', knex);
  if (!allowed) {
    return mappingViewPermissionError();
  }

  // A mapping read is always scoped to one integration, one local entity type,
  // and one realm (null realm meaning the integration is not realm-bound).
  // Anything broader would let one screen enumerate every mapping the tenant
  // has, across integrations and companies.
  if (!params.integrationType || !params.algaEntityType || params.externalRealmId === undefined) {
    return actionError(
      'Mapping lookups require an integration, an entity type, and a realm scope.',
      'msp/integrations:errors.mappings.scopeRequired',
    );
  }

  // Validate the complete scope before consulting the cache or opening the
  // mapping query. A syntactically complete but unknown provider/entity pair,
  // or a realm owned by a different connection, is not a narrower lookup.
  // Treat it as invalid rather than allowing an empty/fallback query.
  try {
    assertKnownIntegrationType(params.integrationType);
    assertCatalogEntityType(params.algaEntityType);
    await assertRealmAllowed(tenant, params.integrationType, params.externalRealmId);
  } catch (error: unknown) {
    if (error instanceof ExpectedExternalMappingError) {
      return actionError(error.message, 'msp/integrations:errors.mappings.scopeRequired');
    }
    logger.error('Failed to validate external mapping read scope', {
      tenantId: tenant,
      integrationType: params.integrationType,
      algaEntityType: params.algaEntityType,
      externalRealmId: params.externalRealmId,
      error,
    });
    return actionError(
      'Unable to validate mapping scope. Please try again.',
      'msp/integrations:errors.mappings.loadFailed'
    );
  }

  const cacheKey = buildCacheKey(tenant, params);
  const cached = getCachedMappings(cacheKey);
  if (cached) {
    logger.debug('External mapping cache hit', { tenantId: tenant, params });
    return cached;
  }

  const { integrationType, algaEntityType, externalRealmId, algaEntityId, externalEntityId } = params;

  logger.debug('External mapping lookup requested', {
    tenantId: tenant,
    integrationType,
    algaEntityType,
    externalRealmId,
    algaEntityId,
    externalEntityId,
  });

  try {
    const mappings = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const query = tenantDb(trx, tenant).table<ExternalEntityMapping>(
        'tenant_external_entity_mappings'
      );

      query.whereNull('deleted_at');

      if (integrationType) {
        query.andWhere({ integration_type: integrationType });
      }
      if (algaEntityType) {
        query.andWhere({ alga_entity_type: algaEntityType });
      }
      if (algaEntityId) {
        query.andWhere({ alga_entity_id: algaEntityId });
      }
      if (externalEntityId) {
        query.andWhere({ external_entity_id: externalEntityId });
      }

      if (externalRealmId !== undefined) {
        if (externalRealmId === null || externalRealmId === '') {
          query.andWhere(function () {
            this.whereNull('external_realm_id').orWhere('external_realm_id', '');
          });
        } else if (integrationType === 'xero') {
          // The UI addresses the canonical connection id, but pre-unification
          // rows persist the organisation id. Accept the organisation id the
          // connection uniquely owns so historical mappings stay visible and
          // editable — never another organisation's rows. Exact key first.
          const connections = await getStoredXeroConnections(tenant);
          const aliasIds = resolveXeroRealmAliasIds(connections, externalRealmId);
          const accepted = aliasIds.length > 0 ? aliasIds : [externalRealmId];
          query.andWhere((builder) => builder.whereIn('external_realm_id', accepted));
          if (accepted.length > 1) {
            query.orderByRaw('CASE WHEN external_realm_id = ? THEN 0 ELSE 1 END', [externalRealmId]);
          }
        } else {
          query.andWhere({ external_realm_id: externalRealmId });
        }
      }

      return await query.select(...MAPPING_COLUMNS).orderBy('updated_at', 'desc');
    });

    logger.debug('External mapping lookup completed', {
      tenantId: tenant,
      results: mappings.length,
    });

    setCachedMappings(cacheKey, mappings);
    return mappings.map(cloneMapping);
  } catch (error: unknown) {
    logger.error('Failed to retrieve external entity mappings', {
      tenantId: tenant,
      error,
    });
    return actionError(
      'Unable to load mapping data. Please try again.',
      'msp/integrations:errors.mappings.loadFailed'
    );
  }
});

// ─── Create ──────────────────────────────────────────────────────────────────

const MAPPINGS_MANAGE_DENIED = {
  message: 'Permission denied: You do not have permission to manage accounting mappings.',
  key: 'msp/integrations:errors.mappings.managePermission',
} as const;

export const createExternalEntityMapping = withAuth(async (
  user,
  { tenant },
  mappingData: CreateMappingData
): Promise<ExternalEntityMapping | ExternalMappingActionError> => {
  const { knex } = await createTenantKnex();
  const allowed = await hasPermission(user, 'accounting_integrations', 'mappings_manage', knex);
  if (!allowed) {
    return permissionError(MAPPINGS_MANAGE_DENIED.message, MAPPINGS_MANAGE_DENIED.key);
  }

  return createMappingRow({ knex, user, tenant, mappingData, validateRealm: true });
});

/**
 * Whether this row's external target is one several entities may legitimately
 * share. Delegates to the shared policy, which mirrors the WHERE predicate of
 * idx_unique_external_mapping.
 */
function sharesExternalTarget(
  integrationType: string,
  algaEntityType: string,
  metadata: Record<string, unknown> | null
): boolean {
  return isSharedMappingTarget(integrationType, algaEntityType, metadata);
}

/** QBO service mappings are the rows QBO item import reasons about as a set. */
function isQboServiceMapping(row: { integration_type?: string; alga_entity_type?: string }): boolean {
  return row.integration_type === 'quickbooks_online' && row.alga_entity_type === 'service';
}

/**
 * The per-row create path shared by the single and bulk actions: validation,
 * insert-or-relink inside its OWN transaction, audit, workflow event, cache
 * invalidation, and error mapping. Because each call owns its transaction, a
 * failure here rolls back only this row.
 *
 * `validateRealm: false` is for the bulk action, which has already run
 * `assertRealmAllowed` once for the (shared) realm.
 */
async function createMappingRow({
  knex,
  user,
  tenant,
  mappingData,
  validateRealm,
  catalogs,
}: {
  knex: Knex;
  user: IUserWithRoles;
  tenant: string;
  mappingData: CreateMappingData;
  validateRealm: boolean;
  /** Shared across a bulk batch; omitted = fresh fetch per call. */
  catalogs?: RemoteCatalogs;
}): Promise<ExternalEntityMapping | ActionMessageError> {
  const {
    integration_type,
    alga_entity_type,
    alga_entity_id,
    external_entity_id,
    external_realm_id,
    metadata: suppliedMetadata,
  } = mappingData;

  if (!external_entity_id || !alga_entity_id) {
    return actionError('Alga entity and external entity ids are required to create a mapping.');
  }

  logger.info('Creating external mapping record', {
    tenantId: tenant,
    integration_type,
    alga_entity_type,
    alga_entity_id,
    external_entity_id,
    external_realm_id,
  });

  try {
    // Provider, entity type, realm and sync state are validated server-side.
    // Invoice mappings additionally take the shared invoice-row lock below;
    // other money-moving entity types remain unsupported by this action.
    assertKnownIntegrationType(integration_type);
    assertMutableMappingEntityType(alga_entity_type);

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Keep invoice-typed writes serialized with invoice void. The persisted
      // mapping cannot land after a void commits because this guard re-checks
      // the invoice status while holding the same row lock as the void path.
      if (alga_entity_type === 'invoice') {
        await lockInvoiceForExternalSync(trx, tenant, alga_entity_id);
      }

      if (validateRealm) {
        await assertRealmAllowed(tenant, integration_type, external_realm_id);
      }
      await assertLocalEntityOwnership(trx, tenant, alga_entity_type, alga_entity_id);

      const normalizedRealm =
        external_realm_id && external_realm_id.trim() !== ''
          ? external_realm_id.trim()
          : null;

      // QBO item import decides over the SET of services on an item, so
      // serialize with it before reading or writing that set.
      if (isQboServiceMapping({ integration_type, alga_entity_type })) {
        await lockQboItemTargets(trx, tenant, [
          { realm: normalizedRealm, itemId: external_entity_id },
        ]);
      }

      let metadata = suppliedMetadata;
      if (alga_entity_type === 'payment_term' && integration_type.startsWith('quickbooks_')) {
        metadata = await paymentMappingMetadata(trx, tenant, alga_entity_id, integration_type,
          external_entity_id, normalizedRealm, suppliedMetadata, catalogs);
      } else if (normalizedRealm) {
        await assertRemoteEntityExists(
          tenant,
          integration_type,
          alga_entity_type,
          external_entity_id,
          normalizedRealm,
          metadata ?? null,
          catalogs
        );
      }

      // A Xero mapping's identity group is the canonical connection id plus the
      // organisation id it uniquely owns. Both the live-conflict check and the
      // tombstone relink must consider the whole group: a canonical tombstone
      // must never be relinked alongside a live historical sibling, and another
      // organisation's tombstones must be left untouched.
      let xeroAliasIds: string[] | null = null;
      if (integration_type === 'xero' && normalizedRealm) {
        const connections = await getStoredXeroConnections(tenant);
        const resolved = resolveXeroRealmAliasIds(connections, normalizedRealm);
        xeroAliasIds = resolved.length > 0 ? resolved : [normalizedRealm];
      }

      // The realm group a conflict is looked for in: the Xero identity group,
      // or the single realm — keyed through COALESCE exactly as both unique
      // indexes are, so a NULL realm and '' are one group.
      const scopeToRealm = <T extends Knex.QueryBuilder>(query: T): T => {
        if (xeroAliasIds) {
          query.whereIn('external_realm_id', xeroAliasIds);
        } else {
          query.whereRaw("COALESCE(external_realm_id, '') = ?", [normalizedRealm ?? '']);
        }
        return query;
      };

      // Entity side: one mapping per Alga entity per realm. Reported here
      // rather than left to idx_unique_alga_mapping's 23505, so the entity-side
      // message does not depend on which index Postgres happens to check
      // first, and so a relink can never revive a second live row for an
      // entity that already has one.
      if (xeroAliasIds) {
        const liveConflict = await tenantDb(trx, tenant)
          .table<ExternalEntityMapping>('tenant_external_entity_mappings')
          .where({ tenant, integration_type, alga_entity_type, alga_entity_id })
          .whereNull('deleted_at')
          .whereIn('external_realm_id', xeroAliasIds)
          .first();
        if (liveConflict) {
          throw new ExpectedExternalMappingError(
            'A mapping for this entity already exists for the connected Xero organisation. Edit the existing mapping instead.'
          );
        }
      } else {
        const liveForEntity = await scopeToRealm(
          tenantDb(trx, tenant)
            .table<ExternalEntityMapping>('tenant_external_entity_mappings')
            .where({ tenant, integration_type, alga_entity_type, alga_entity_id })
            .whereNull('deleted_at')
        ).first();
        if (liveForEntity) {
          throw new MappingConflictError(duplicateMappingError());
        }
      }

      // Target side: the external target is reserved by LIVE mappings only.
      // A tombstone reserves nothing, so this check — not a 23505 from
      // idx_unique_external_mapping — is what reports a real conflict, and an
      // unlinked row can no longer block the target it used to hold. The
      // query mirrors the index predicate: rows outside the index share their
      // target by design, and a row for THIS entity is an entity-side
      // conflict, reported above.
      if (!sharesExternalTarget(integration_type, alga_entity_type, metadata ?? null)) {
        const targetQuery = tenantDb(trx, tenant)
          .table<ExternalEntityMapping>('tenant_external_entity_mappings')
          .where({ tenant, integration_type, alga_entity_type, external_entity_id })
          .whereNot({ alga_entity_id })
          .whereNull('deleted_at');
        if (integration_type === 'xero') {
          targetQuery.whereRaw("COALESCE(metadata ->> 'xeroTargetKind', 'item') <> 'account'");
        }
        const targetHolder = await scopeToRealm(targetQuery).first();
        if (targetHolder) {
          throw new MappingConflictError(
            duplicateTargetError({ integration_type, alga_entity_type })
          );
        }
      }

      // Relink: an earlier unlink tombstones the row; creating the same mapping
      // again is the explicit relink choice, so restore the row in place. The
      // tombstone must belong to the requested organisation's identity group.
      const tombstoneQuery = tenantDb(trx, tenant)
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .where({
          tenant,
          integration_type,
          alga_entity_type,
          alga_entity_id,
        })
        .whereNotNull('deleted_at');
      if (xeroAliasIds) {
        tombstoneQuery.whereIn('external_realm_id', xeroAliasIds);
      }
      const tombstoned = await tombstoneQuery.first();

      if (tombstoned) {
        const patch: Partial<ExternalEntityMapping> = {
          external_entity_id,
          external_realm_id: normalizedRealm,
          // A manual link is always manual_link — even a hostile caller cannot
          // relink a tombstone into a fabricated 'synced' state.
          sync_status: 'manual_link',
          metadata: metadata ?? null,
          deleted_at: null,
          updated_at: new Date().toISOString(),
        };
        const [relinked] = await tenantDb(trx, tenant)
          .table<ExternalEntityMapping>('tenant_external_entity_mappings')
          .where({ id: tombstoned.id })
          .update(patch)
          .returning('*');
        if (!relinked) {
          throw new ExpectedExternalMappingError('Unable to relink mapping. Please try again.');
        }

        // Re-creating the same mapping after an unlink is the explicit relink
        // choice, so it is audited as a CREATE with the tombstone as the
        // before-state.
        await writeMappingAudit(trx, {
          tenant,
          userId: user?.user_id,
          operation: 'CREATE',
          mapping: relinked,
          before: tombstoned,
          details: { relinked: true },
        });

        return { newMapping: relinked, relinkedFrom: tombstoned };
      }

      const [newMapping] = await tenantDb(trx, tenant)
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .insert({
          id: trx.raw('gen_random_uuid()'),
          tenant,
          integration_type,
          alga_entity_type,
          alga_entity_id,
          external_entity_id,
          external_realm_id: normalizedRealm,
          // Sync state is server-derived; caller-supplied state is ignored.
          sync_status: 'manual_link',
          metadata: metadata ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .returning('*');

      if (!newMapping) {
        throw new ExpectedExternalMappingError('Unable to save mapping. Please try again.');
      }

      await writeMappingAudit(trx, {
        tenant,
        userId: user?.user_id,
        operation: 'CREATE',
        mapping: newMapping,
      });

      return { newMapping, relinkedFrom: null };
    });

    const { newMapping, relinkedFrom } = result;

    logger.info('External mapping created', {
      tenantId: tenant,
      mappingId: newMapping.id,
      relinked: Boolean(relinkedFrom),
    });

    const actor = user?.user_id
      ? ({ actorType: 'USER', actorUserId: user.user_id } as const)
      : ({ actorType: 'SYSTEM' } as const);

    const changedAt = newMapping.updated_at ?? new Date().toISOString();
    const { payload, idempotencyKey } = buildExternalMappingChangedPublishParams({
      after: newMapping as unknown as TenantExternalEntityMappingRow,
      changedAt,
    });

    await publishWorkflowEvent({
      eventType: 'EXTERNAL_MAPPING_CHANGED',
      payload,
      ctx: { tenantId: tenant, occurredAt: changedAt, actor },
      idempotencyKey,
    });

    invalidateTenantMappingCache(tenant);

    await writeAccountingAudit(knex, tenant, 'accounting_mapping_created', {
      userId: user.user_id,
      provider: newMapping.integration_type as AccountingAuditProvider,
      recordId: newMapping.id,
      details: {
        alga_entity_type: newMapping.alga_entity_type,
        alga_entity_id: newMapping.alga_entity_id,
        external_entity_id: newMapping.external_entity_id,
        external_realm_id: newMapping.external_realm_id ?? null,
        relinked: Boolean(relinkedFrom),
      },
    }).catch((auditError) => {
      logger.warn('Failed to write mapping-created audit entry', { tenantId: tenant, error: auditError });
    });

    return cloneMapping(newMapping);
  } catch (error: any) {
    logger.error('Failed to create external entity mapping', {
      tenantId: tenant,
      integration_type,
      alga_entity_type,
      alga_entity_id,
      external_entity_id,
      external_realm_id,
      error,
    });

    if (error instanceof MappingConflictError) {
      return error.conflict;
    }

    const uniqueViolation = mapUniqueViolation(error, { integration_type, alga_entity_type });
    if (uniqueViolation) {
      return uniqueViolation;
    }

    if (error?.code === ACCOUNTING_EXPORT_INVOICE_CANCELLED) {
      return actionError(
        'The invoice has been voided and cannot be mapped to the accounting integration.',
        'msp/integrations:errors.mappings.invoiceCancelled'
      );
    }
    if (error?.code === ACCOUNTING_EXPORT_INVOICE_NOT_FOUND) {
      return actionError(
        'The invoice no longer exists and cannot be mapped to the accounting integration.',
        'msp/integrations:errors.mappings.invoiceNotFound'
      );
    }

    if (error instanceof ExpectedExternalMappingError) {
      return actionError(error.message);
    }

    return actionError(
      'Unable to save mapping. Please try again.',
      'msp/integrations:errors.mappings.saveFailed'
    );
  }
}

function integrationRequiresExplicitKind(row: CreateMappingData): boolean {
  if (row.integration_type !== 'xero' || row.alga_entity_type !== 'service') return false;
  const kind = row.metadata?.[XERO_TARGET_KIND_METADATA_KEY];
  return kind !== 'item' && kind !== 'account';
}

export interface BulkCreateMappingRowResult {
  alga_entity_id: string;
  ok: boolean;
  mapping?: ExternalEntityMapping;
  error?: string;
  messageKey?: string;
}

/**
 * Bulk create: permission and realm are checked ONCE, then every row runs
 * through the same `createMappingRow` as the single create, each in its own
 * transaction so one bad row (duplicate, stale catalog entry) cannot abort or
 * roll back the others. Row-level failures are returned as results — only a
 * permission failure is returned as a top-level error.
 */
export const createExternalEntityMappings = withAuth(async (
  user,
  { tenant },
  rows: CreateMappingData[]
): Promise<BulkCreateMappingRowResult[] | ActionPermissionError> => {
  const { knex } = await createTenantKnex();
  const allowed = await hasPermission(user, 'accounting_integrations', 'mappings_manage', knex);
  if (!allowed) {
    return permissionError(MAPPINGS_MANAGE_DENIED.message, MAPPINGS_MANAGE_DENIED.key);
  }

  if (rows.length === 0) return [];
  const startedAt = Date.now();

  // The batch shares one realm check per distinct (integration, realm) pair —
  // the UI sends a single pair, so this is one check in practice.
  const realmFailures = new Map<string, string>();
  const checked = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([row.integration_type, row.external_realm_id ?? null]);
    if (checked.has(key)) continue;
    checked.add(key);
    try {
      assertKnownIntegrationType(row.integration_type);
      await assertRealmAllowed(tenant, row.integration_type, row.external_realm_id);
    } catch (error: unknown) {
      realmFailures.set(
        key,
        error instanceof ExpectedExternalMappingError
          ? error.message
          : 'Unable to validate the connected organisation. Please try again.'
      );
    }
  }

  // One snapshot per batch: each client/catalog is fetched at most once.
  const catalogs = createRemoteCatalogs(true);

  // Look up every QuickBooks item now, while no transaction or lock is open.
  const qboItemIds = new Map<string, string[]>();
  for (const row of rows) {
    const realm = row.external_realm_id?.trim();
    if (
      row.integration_type !== 'quickbooks_online' ||
      !isQboBatchedItemType(row.alga_entity_type) ||
      !row.alga_entity_id ||
      !row.external_entity_id ||
      !realm ||
      realmFailures.has(JSON.stringify([row.integration_type, row.external_realm_id ?? null]))
    ) {
      continue;
    }
    const ids = qboItemIds.get(realm);
    if (ids) ids.push(row.external_entity_id);
    else qboItemIds.set(realm, [row.external_entity_id]);
  }
  const prefetchStartedAt = Date.now();
  for (const [realm, ids] of qboItemIds) {
    await catalogs.prefetchQboItems(tenant, realm, ids);
  }
  const prefetchMs = Date.now() - prefetchStartedAt;

  const results: BulkCreateMappingRowResult[] = [];
  for (const row of rows) {
    const key = JSON.stringify([row.integration_type, row.external_realm_id ?? null]);
    const realmFailure = realmFailures.get(key);
    if (realmFailure) {
      results.push({ alga_entity_id: row.alga_entity_id, ok: false, error: realmFailure });
      continue;
    }
    // Bulk rows never rely on the single-create legacy rule ("no kind means
    // item"): a Xero service row must carry an explicit, recognised kind.
    if (integrationRequiresExplicitKind(row)) {
      results.push({
        alga_entity_id: row.alga_entity_id,
        ok: false,
        error: 'Xero service mappings must declare xeroTargetKind as "item" or "account".',
      });
      continue;
    }
    try {
      const result = await createMappingRow({
        knex,
        user,
        tenant,
        mappingData: row,
        validateRealm: false,
        catalogs,
      });
      if (isActionMessageError(result)) {
        // withAuth only localizes a top-level error. Translate each rejected
        // row before the bulk grid receives its error string.
        const localized = await localizeActionError(result);
        results.push({
          alga_entity_id: row.alga_entity_id, ok: false,
          error: localized.actionError, messageKey: getActionErrorMessageKey(localized),
        });
      } else {
        results.push({ alga_entity_id: row.alga_entity_id, ok: true, mapping: result });
      }
    } catch (error: unknown) {
      // createMappingRow maps its own errors; this is a last-resort guard so a
      // surprise never turns into a top-level throw for the whole batch.
      logger.error('Unexpected failure in bulk mapping row', { tenantId: tenant, error });
      results.push({
        alga_entity_id: row.alga_entity_id,
        ok: false,
        error: 'Unable to save mapping. Please try again.',
      });
    }
  }
  logger.info('Bulk external mapping batch finished', {
    tenantId: tenant,
    rowCount: rows.length,
    prefetchMs,
    totalMs: Date.now() - startedAt,
  });
  return results;
});

// ─── Update ──────────────────────────────────────────────────────────────────

export const updateExternalEntityMapping = withAuth(async (
  user,
  { tenant },
  mappingId: string,
  updates: UpdateMappingData
): Promise<ExternalEntityMapping | ExternalMappingActionError> => {
  const { knex } = await createTenantKnex();
  const allowed = await hasPermission(user, 'accounting_integrations', 'mappings_manage', knex);
  if (!allowed) {
    return permissionError(
      'Permission denied: You do not have permission to manage accounting mappings.',
      'msp/integrations:errors.mappings.managePermission'
    );
  }

  if (!mappingId) {
    return actionError('Mapping ID is required for update.', 'msp/integrations:errors.mappings.idRequiredForUpdate');
  }

  // Pick only the declared editable fields. A direct server-action caller can
  // send extra JSON keys despite the TypeScript signature; those keys must
  // never reach the database or turn a catalog mapping into an invoice mapping.
  const updatePayload: Partial<ExternalEntityMapping> = {};
  if (updates.alga_entity_id !== undefined) updatePayload.alga_entity_id = updates.alga_entity_id;
  if (updates.external_entity_id !== undefined) updatePayload.external_entity_id = updates.external_entity_id;
  if (updates.metadata !== undefined) updatePayload.metadata = updates.metadata ?? null;

  if (Object.keys(updatePayload).length === 0) {
    return actionError('No update data provided.', 'msp/integrations:errors.mappings.noUpdateData');
  }

  logger.info('Updating external mapping', {
    tenantId: tenant,
    mappingId,
    hasMetadata: updates.metadata !== undefined,
    hasExternalEntityIdUpdate: updates.external_entity_id !== undefined,
  });

  let updateScope: { integration_type?: string; alga_entity_type?: string } | null = null;
  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const before = await db
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .where({ id: mappingId })
        .first();

      if (!before) {
        throw new ExpectedExternalMappingError('Mapping not found. Refresh mappings and try again.');
      }
      if (before.deleted_at) {
        throw new ExpectedExternalMappingError(
          'Mapping is unlinked. Create it again to relink the entity.'
        );
      }

      updateScope = {
        integration_type: before.integration_type,
        alga_entity_type: before.alga_entity_type,
      };

      // Old and new item targets are locked together in sorted order, then the
      // row is re-read so the decision below uses the locked state.
      if (isQboServiceMapping(before)) {
        await lockQboItemTargets(trx, tenant, [
          { realm: before.external_realm_id, itemId: before.external_entity_id },
          { realm: before.external_realm_id, itemId: updatePayload.external_entity_id },
        ]);
        const locked = await db
          .table<ExternalEntityMapping>('tenant_external_entity_mappings')
          .where({ id: mappingId })
          .first();
        if (
          !locked ||
          locked.deleted_at ||
          locked.external_entity_id !== before.external_entity_id
        ) {
          throw new ExpectedExternalMappingError('Mapping changed while saving. Refresh mappings and try again.');
        }
      }

      // Realm, provider and entity-type fields are not editable here. The
      // persisted entity type determines whether the invoice lock is required.
      assertMutableMappingEntityType(before.alga_entity_type);
      assertKnownIntegrationType(before.integration_type);

      // Invoice mapping writes share the same invoice-row lock as exports and
      // voids. The persisted type controls this decision; caller-supplied type
      // fields were discarded when updatePayload was built above. Lock both
      // invoice rows in stable order when retargeting the local invoice.
      if (before.alga_entity_type === 'invoice') {
        const targetInvoiceId = updatePayload.alga_entity_id ?? before.alga_entity_id;
        await lockInvoicesForExternalSync(trx, tenant, [before.alga_entity_id, targetInvoiceId]);
      }

      if (updatePayload.external_entity_id !== undefined && !updatePayload.external_entity_id) {
        throw new ExpectedExternalMappingError('External entity id is required.');
      }
      // Re-prove the remote target when the external id changes — and, for
      // Xero, when metadata changes too: metadata carries the explicit
      // item-vs-account target kind, and a kind flip re-points the same code
      // at a different catalog. The effective (id, metadata) pair after this
      // update is what must exist remotely.
      const externalIdChanged = updatePayload.external_entity_id !== undefined;
      const metadataChanged = updatePayload.metadata !== undefined;
      if (before.alga_entity_type === 'payment_term' && before.integration_type.startsWith('quickbooks_')) {
        updatePayload.metadata = await paymentMappingMetadata(
          trx, tenant, updatePayload.alga_entity_id ?? before.alga_entity_id, before.integration_type,
          updatePayload.external_entity_id ?? before.external_entity_id, before.external_realm_id ?? null,
          metadataChanged ? updatePayload.metadata : before.metadata,
        );
      } else if (
        before.external_realm_id &&
        (externalIdChanged || (metadataChanged && before.integration_type === 'xero'))
      ) {
        await assertRemoteEntityExists(
          tenant,
          before.integration_type,
          before.alga_entity_type,
          updatePayload.external_entity_id ?? before.external_entity_id,
          before.external_realm_id,
          (metadataChanged ? updatePayload.metadata : before.metadata) as
            | Record<string, unknown>
            | null
        );
      }
      if (updatePayload.alga_entity_id !== undefined) {
        if (!updatePayload.alga_entity_id) {
          throw new ExpectedExternalMappingError('Alga entity id is required.');
        }
        await assertLocalEntityOwnership(trx, tenant, before.alga_entity_type, updatePayload.alga_entity_id);
      }

      // Progressive identity migration: editing a pre-unification
      // organisation-keyed mapping rewrites its realm to the owning connection
      // id, so the canonical identity converges. A collision with an existing
      // canonical row surfaces as the duplicate error below.
      if (before.integration_type === 'xero' && before.external_realm_id) {
        const connections = await getStoredXeroConnections(tenant);
        const canonicalRealm = normalizeXeroConnectionSelection(connections, before.external_realm_id);
        if (canonicalRealm && canonicalRealm !== before.external_realm_id) {
          updatePayload.external_realm_id = canonicalRealm;
        }
      }

      updatePayload.updated_at = new Date().toISOString();

      const [after] = await db
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .where({ id: mappingId })
        .update(updatePayload)
        .returning('*');

      if (!after) {
        throw new ExpectedExternalMappingError('Unable to update mapping. Please try again.');
      }

      await writeMappingAudit(trx, {
        tenant,
        userId: user?.user_id,
        operation: 'UPDATE',
        mapping: after,
        before,
      });

      return { before, after };
    });

    const { before, after } = result;

    logger.info('External mapping updated', {
      tenantId: tenant,
      mappingId: after.id,
    });

    const actor = user?.user_id
      ? ({ actorType: 'USER', actorUserId: user.user_id } as const)
      : ({ actorType: 'SYSTEM' } as const);

    const changedAt = after.updated_at ?? new Date().toISOString();
    const { payload, idempotencyKey } = buildExternalMappingChangedPublishParams({
      before: before as unknown as TenantExternalEntityMappingRow,
      after: after as unknown as TenantExternalEntityMappingRow,
      changedAt,
    });

    await publishWorkflowEvent({
      eventType: 'EXTERNAL_MAPPING_CHANGED',
      payload,
      ctx: { tenantId: tenant, occurredAt: changedAt, actor },
      idempotencyKey,
    });

    invalidateTenantMappingCache(tenant);

    await writeAccountingAudit(knex, tenant, 'accounting_mapping_updated', {
      userId: user.user_id,
      provider: after.integration_type as AccountingAuditProvider,
      recordId: after.id,
      details: {
        before: {
          alga_entity_id: before?.alga_entity_id ?? null,
          external_entity_id: before?.external_entity_id ?? null,
          sync_status: before?.sync_status ?? null,
          external_realm_id: before?.external_realm_id ?? null,
        },
        after: {
          alga_entity_id: after.alga_entity_id,
          external_entity_id: after.external_entity_id,
          sync_status: after.sync_status ?? null,
          external_realm_id: after.external_realm_id ?? null,
        },
      },
    }).catch((auditError) => {
      logger.warn('Failed to write mapping-updated audit entry', { tenantId: tenant, error: auditError });
    });

    return cloneMapping(after);
  } catch (error: unknown) {
    if (error instanceof MappingConflictError) return error.conflict;
    logger.error('Failed to update external mapping', {
      tenantId: tenant,
      mappingId,
      error,
    });
    if (error instanceof ExpectedExternalMappingError) {
      return actionError(error.message);
    }
    const updateError = error as { code?: string } | null;
    if (updateError?.code === '23505') {
      return mapUniqueViolation(error, updateScope ?? {}) ?? actionError(
        'A mapping already exists for this entity. Edit the existing mapping instead.',
        'msp/integrations:errors.mappings.duplicate'
      );
    }
    if (updateError?.code === ACCOUNTING_EXPORT_INVOICE_CANCELLED) {
      return actionError(
        'The invoice has been voided and cannot be mapped to the accounting integration.',
        'msp/integrations:errors.mappings.invoiceCancelled'
      );
    }
    if (updateError?.code === ACCOUNTING_EXPORT_INVOICE_NOT_FOUND) {
      return actionError(
        'The invoice no longer exists and cannot be mapped to the accounting integration.',
        'msp/integrations:errors.mappings.invoiceNotFound'
      );
    }
    return actionError(
      'Unable to update mapping. Please try again.',
      'msp/integrations:errors.mappings.updateFailed'
    );
  }
});

// ─── Unlink (tombstone) ──────────────────────────────────────────────────────

export const deleteExternalEntityMapping = withAuth(async (
  user,
  { tenant },
  mappingId: string
): Promise<{ success: true } | ExternalMappingActionError> => {
  const { knex } = await createTenantKnex();
  const allowed = await hasPermission(user, 'accounting_integrations', 'mappings_manage', knex);
  if (!allowed) {
    return permissionError(
      'Permission denied: You do not have permission to manage accounting mappings.',
      'msp/integrations:errors.mappings.managePermission'
    );
  }

  if (!mappingId) {
    return actionError('Mapping ID is required for deletion.', 'msp/integrations:errors.mappings.idRequiredForDelete');
  }

  logger.info('Unlinking external mapping', { tenantId: tenant, mappingId });

  try {
    const tombstoned = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const before = await db
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .where({ id: mappingId })
        .first();

      if (!before) {
        throw new ExpectedExternalMappingError('Mapping not found. Refresh mappings and try again.');
      }

      assertMutableMappingEntityType(before.alga_entity_type);

      if (before.deleted_at) {
        return { before, after: before };
      }

      if (isQboServiceMapping(before)) {
        await lockQboItemTargets(trx, tenant, [
          { realm: before.external_realm_id, itemId: before.external_entity_id },
        ]);
        const locked = await db
          .table<ExternalEntityMapping>('tenant_external_entity_mappings')
          .where({ id: mappingId })
          .first();
        if (!locked || locked.external_entity_id !== before.external_entity_id) {
          throw new ExpectedExternalMappingError('Mapping changed while unlinking. Refresh mappings and try again.');
        }
      }

      const now = new Date().toISOString();

      // Unlink the whole canonical identity group for this entity, not just the
      // selected row. A Xero entity can have a canonical connection-keyed row
      // and a pre-unification organisation-keyed row at once; tombstoning only
      // one would let the other resurface as a hidden export fallback.
      let realmIds: string[] | null = before.external_realm_id
        ? [before.external_realm_id]
        : null;
      if (before.integration_type === 'xero' && before.external_realm_id) {
        const connections = await getStoredXeroConnections(tenant);
        const resolved = resolveXeroRealmAliasIds(connections, before.external_realm_id);
        realmIds = resolved.length > 0 ? resolved : [before.external_realm_id];
      }

      const tombstoneQuery = db
        .table<ExternalEntityMapping>('tenant_external_entity_mappings')
        .where({
          tenant,
          integration_type: before.integration_type,
          alga_entity_type: before.alga_entity_type,
          alga_entity_id: before.alga_entity_id,
        })
        .whereNull('deleted_at');
      if (realmIds && realmIds.length > 0) {
        tombstoneQuery.whereIn('external_realm_id', realmIds);
      } else {
        tombstoneQuery.whereNull('external_realm_id');
      }

      const rows = await tombstoneQuery
        .update({
          deleted_at: now,
          sync_status: 'unlinked',
          updated_at: now,
        })
        .returning('*');

      const after = rows.find((row) => row.id === mappingId) ?? rows[0];

      if (!after) {
        throw new ExpectedExternalMappingError('Unable to unlink mapping. Please try again.');
      }

      await writeMappingAudit(trx, {
        tenant,
        userId: user?.user_id,
        operation: 'UNLINK',
        mapping: after,
        before,
        details: { tombstoned: true },
      });

      return { before, after };
    });

    logger.info('External mapping unlinked', { tenantId: tenant, mappingId });

    const actor = user?.user_id
      ? ({ actorType: 'USER', actorUserId: user.user_id } as const)
      : ({ actorType: 'SYSTEM' } as const);

    const changedAt = tombstoned.after.updated_at ?? new Date().toISOString();
    const { payload, idempotencyKey } = buildExternalMappingChangedPublishParams({
      before: tombstoned.before as unknown as TenantExternalEntityMappingRow,
      after: null,
      changedAt,
    });

    await publishWorkflowEvent({
      eventType: 'EXTERNAL_MAPPING_CHANGED',
      payload,
      ctx: { tenantId: tenant, occurredAt: changedAt, actor },
      idempotencyKey,
    });

    invalidateTenantMappingCache(tenant);

    await writeAccountingAudit(knex, tenant, 'accounting_mapping_deleted', {
      userId: user.user_id,
      provider: tombstoned.before.integration_type as AccountingAuditProvider,
      recordId: tombstoned.before.id,
      details: {
        alga_entity_type: tombstoned.before.alga_entity_type,
        alga_entity_id: tombstoned.before.alga_entity_id,
        external_entity_id: tombstoned.before.external_entity_id,
        external_realm_id: tombstoned.before.external_realm_id ?? null,
      },
    }).catch((auditError) => {
      logger.warn('Failed to write mapping-deleted audit entry', { tenantId: tenant, error: auditError });
    });

    return { success: true };
  } catch (error: unknown) {
    logger.error('Failed to unlink external entity mapping', {
      tenantId: tenant,
      mappingId,
      error,
    });
    if (error instanceof ExpectedExternalMappingError) {
      return actionError(error.message);
    }
    return actionError(
      'Unable to delete mapping. Please try again.',
      'msp/integrations:errors.mappings.deleteFailed'
    );
  }
});
