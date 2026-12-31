import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { EntraMappingPartitionCriteria } from '../../../../interfaces/entra.interfaces';
import {
  decodeEntraMappingPartitionCriteria,
  mapEntraManagedTenantRow,
  toNullableBooleanValue,
} from '../entraRowMappers';
import {
  extractDomainFromEmailOrUrl,
  findExactDomainMatches,
  type ExactDomainMatcherClient,
} from './matchers/exactDomainMatcher';
import {
  findSecondaryDomainMatches,
  type SecondaryDomainMatcherClient,
} from './matchers/secondaryDomainMatcher';
import {
  findFuzzyClientCandidates,
  type FuzzyMatcherClient,
} from './matchers/fuzzyMatcher';

export interface PreviewTenant {
  managedTenantId: string;
  entraTenantId: string;
  displayName: string | null;
  primaryDomain: string | null;
  sourceUserCount: number;
  existingMappings: PreviewMappingSettings[];
  existingMapping?: PreviewMappingSettings | null;
  mappingState?: 'mapped' | 'create_new' | 'skip_for_now' | 'needs_review';
  mappedClientId?: string | null;
}

interface PreviewCandidate {
  clientId: string;
  clientName: string;
  confidenceScore: number;
  reason: 'exact_domain' | 'secondary_domain' | 'fuzzy_name';
  matchedDomain?: string;
  autoMatch?: false;
}

export interface PreviewMappingSettings {
  mappingId: string;
  clientId: string | null;
  clientName: string | null;
  mappingState: string | null;
  partitionCriteria: EntraMappingPartitionCriteria | null;
  deactivateExcludedContacts: boolean | null;
  revision: number;
  clientPortalEntraProvisioningMode: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId: string | null;
  clientPortalEntitlementMembershipMode: 'direct' | 'transitive';
  clientPortalDefaultRoleName: string | null;
  clientPortalWorkflowTarget: string | null;
  clientPortalWorkflowConfig: Record<string, unknown> | null;
}

export interface EntraMappingPreviewResult {
  autoMatched: Array<PreviewTenant & { match: PreviewCandidate }>;
  fuzzyCandidates: Array<PreviewTenant & { candidates: PreviewCandidate[] }>;
  unmatched: PreviewTenant[];
}

interface ClientRow {
  client_id: string;
  client_name: string;
  url: string | null;
  properties: Record<string, unknown> | null;
  billing_email: string | null;
}

interface MappingRow {
  mapping_id?: string | null;
  managed_tenant_id: string;
  client_id: string | null;
  mapping_state: string | null;
  partition_criteria?: unknown;
  deactivate_excluded_contacts?: unknown;
  revision?: unknown;
  client_portal_entra_provisioning_mode?: string | null;
  client_portal_entitlement_group_id?: string | null;
  client_portal_entitlement_membership_mode?: string | null;
  client_portal_default_role_name?: string | null;
  client_portal_workflow_target?: string | null;
  client_portal_workflow_config?: unknown;
}

function toObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function buildDomainCandidates(
  clients: ClientRow[],
  inboundDomainsByClient: Map<string, string[]>
): {
  exactClients: ExactDomainMatcherClient[];
  secondaryClients: SecondaryDomainMatcherClient[];
  fuzzyClients: FuzzyMatcherClient[];
} {
  const exactClients: ExactDomainMatcherClient[] = [];
  const secondaryClients: SecondaryDomainMatcherClient[] = [];
  const fuzzyClients: FuzzyMatcherClient[] = [];

  for (const client of clients) {
    const properties = toObject(client.properties);

    const primaryDomainSet = new Set<string>();
    const secondaryDomainSet = new Set<string>();

    const primaryDomains = [
      extractDomainFromEmailOrUrl(client.url),
      extractDomainFromEmailOrUrl(typeof properties.website === 'string' ? properties.website : null),
      extractDomainFromEmailOrUrl(typeof properties.domain === 'string' ? properties.domain : null),
    ].filter((value): value is string => Boolean(value));

    for (const domain of primaryDomains) {
      primaryDomainSet.add(domain);
    }

    const secondaryDomains = [
      extractDomainFromEmailOrUrl(client.billing_email),
      extractDomainFromEmailOrUrl(
        typeof properties.emailDomain === 'string' ? properties.emailDomain : null
      ),
      ...((inboundDomainsByClient.get(client.client_id) || []).map((domain) =>
        extractDomainFromEmailOrUrl(domain)
      )),
    ].filter((value): value is string => Boolean(value));

    for (const domain of secondaryDomains) {
      secondaryDomainSet.add(domain);
    }

    exactClients.push({
      clientId: client.client_id,
      clientName: client.client_name,
      primaryDomains: Array.from(primaryDomainSet),
    });

    secondaryClients.push({
      clientId: client.client_id,
      clientName: client.client_name,
      secondaryDomains: Array.from(secondaryDomainSet),
    });

    fuzzyClients.push({
      clientId: client.client_id,
      clientName: client.client_name,
    });
  }

  return { exactClients, secondaryClients, fuzzyClients };
}

function normalizeProvisioningMode(
  value: unknown
): 'inherit' | 'disabled' | 'built_in' | 'workflow_managed' {
  if (value === 'disabled' || value === 'built_in' || value === 'workflow_managed') {
    return value;
  }
  return 'inherit';
}

function toNullableObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeRevision(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function mapExistingMapping(
  row: MappingRow,
  clientNameById: ReadonlyMap<string, string>
): PreviewMappingSettings {
  const clientId = row.client_id ? String(row.client_id) : null;
  return {
    mappingId: row.mapping_id ? String(row.mapping_id) : '',
    clientId,
    clientName: clientId ? (clientNameById.get(clientId) ?? null) : null,
    mappingState: row.mapping_state ? String(row.mapping_state) : null,
    partitionCriteria: decodeEntraMappingPartitionCriteria(row.partition_criteria),
    deactivateExcludedContacts: toNullableBooleanValue(
      row.deactivate_excluded_contacts,
      'deactivate_excluded_contacts'
    ),
    revision: normalizeRevision(row.revision),
    clientPortalEntraProvisioningMode: normalizeProvisioningMode(
      row.client_portal_entra_provisioning_mode
    ),
    clientPortalEntitlementGroupId: row.client_portal_entitlement_group_id
      ? String(row.client_portal_entitlement_group_id)
      : null,
    clientPortalEntitlementMembershipMode:
      row.client_portal_entitlement_membership_mode === 'direct' ? 'direct' : 'transitive',
    clientPortalDefaultRoleName: row.client_portal_default_role_name
      ? String(row.client_portal_default_role_name)
      : null,
    clientPortalWorkflowTarget: row.client_portal_workflow_target
      ? String(row.client_portal_workflow_target)
      : null,
    clientPortalWorkflowConfig: toNullableObject(row.client_portal_workflow_config),
  };
}

function comparePreviewMappings(a: PreviewMappingSettings, b: PreviewMappingSettings): number {
  const nameA = (a.clientName || a.clientId || '').toLowerCase();
  const nameB = (b.clientName || b.clientId || '').toLowerCase();
  if (nameA !== nameB) return nameA.localeCompare(nameB);
  const clientA = a.clientId || '';
  const clientB = b.clientId || '';
  if (clientA !== clientB) return clientA.localeCompare(clientB);
  return a.mappingId.localeCompare(b.mappingId);
}

export async function buildEntraMappingPreview(
  tenant: string
): Promise<EntraMappingPreviewResult> {
  const { managedTenants, clients, inboundDomains, activeMappings } = await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    const [managedTenantRows, clientRows, inboundDomainRows, activeMappingRows] = await Promise.all([
      db.table('entra_managed_tenants')
        .orderByRaw('coalesce(display_name, entra_tenant_id) asc')
        .select('*'),
      db.table('clients')
        .select('client_id', 'client_name', 'url', 'properties', 'billing_email'),
      db.table('client_inbound_email_domains')
        .select('client_id', 'domain'),
      db.table('entra_client_tenant_mappings')
        .where({ is_active: true })
        .select(
          'mapping_id',
          'managed_tenant_id',
          'client_id',
          'mapping_state',
          'partition_criteria',
          'deactivate_excluded_contacts',
          'revision',
          'client_portal_entra_provisioning_mode',
          'client_portal_entitlement_group_id',
          'client_portal_entitlement_membership_mode',
          'client_portal_default_role_name',
          'client_portal_workflow_target',
          'client_portal_workflow_config'
        ),
    ]);

    return {
      managedTenants: managedTenantRows,
      clients: clientRows as ClientRow[],
      inboundDomains: inboundDomainRows as Array<{ client_id: string; domain: string }>,
      activeMappings: activeMappingRows as MappingRow[],
    };
  });

  const clientNameById = new Map<string, string>();
  for (const client of clients) {
    if (client.client_id) {
      clientNameById.set(String(client.client_id), String(client.client_name || ''));
    }
  }

  const mappingsByManagedTenantId = new Map<string, PreviewMappingSettings[]>();
  for (const row of activeMappings) {
    if (row.managed_tenant_id) {
      const managedTenantKey = String(row.managed_tenant_id);
      const bucket = mappingsByManagedTenantId.get(managedTenantKey) || [];
      bucket.push(mapExistingMapping(row, clientNameById));
      mappingsByManagedTenantId.set(managedTenantKey, bucket);
    }
  }
  for (const bucket of mappingsByManagedTenantId.values()) {
    bucket.sort(comparePreviewMappings);
  }

  const inboundDomainsByClient = new Map<string, string[]>();
  for (const row of inboundDomains) {
    const current = inboundDomainsByClient.get(row.client_id) || [];
    current.push(row.domain);
    inboundDomainsByClient.set(row.client_id, current);
  }

  const { exactClients, secondaryClients, fuzzyClients } = buildDomainCandidates(
    clients,
    inboundDomainsByClient
  );

  const autoMatched: Array<PreviewTenant & { match: PreviewCandidate }> = [];
  const fuzzyCandidates: Array<PreviewTenant & { candidates: PreviewCandidate[] }> = [];
  const unmatched: PreviewTenant[] = [];

  for (const rawManagedTenant of managedTenants) {
    const mapped = mapEntraManagedTenantRow(rawManagedTenant as Record<string, unknown>);
    const existingMappings = mappingsByManagedTenantId.get(mapped.managed_tenant_id) ?? [];
    const primaryExistingMapping = existingMappings[0] ?? null;
    const tenantPreview: PreviewTenant = {
      managedTenantId: mapped.managed_tenant_id,
      entraTenantId: mapped.entra_tenant_id,
      displayName: mapped.display_name,
      primaryDomain: mapped.primary_domain,
      sourceUserCount: mapped.source_user_count,
      existingMappings,
      existingMapping: primaryExistingMapping,
      mappingState: (primaryExistingMapping?.mappingState ?? undefined) as PreviewTenant['mappingState'],
      mappedClientId: primaryExistingMapping?.clientId || null,
    };

    const exactMatches = findExactDomainMatches(mapped.primary_domain, exactClients);
    if (exactMatches.length === 1) {
      const exactMatch = exactMatches[0];
      autoMatched.push({
        ...tenantPreview,
        match: {
          clientId: exactMatch.clientId,
          clientName: exactMatch.clientName,
          confidenceScore: exactMatch.confidenceScore,
          reason: exactMatch.reason,
          matchedDomain: exactMatch.matchedDomain,
        },
      });
      continue;
    }

    const candidateByClient = new Map<string, PreviewCandidate>();

    for (const exactMatch of exactMatches) {
      candidateByClient.set(exactMatch.clientId, {
        clientId: exactMatch.clientId,
        clientName: exactMatch.clientName,
        confidenceScore: exactMatch.confidenceScore,
        reason: exactMatch.reason,
        matchedDomain: exactMatch.matchedDomain,
      });
    }

    const secondaryMatches = findSecondaryDomainMatches(mapped.primary_domain, secondaryClients);
    for (const secondaryMatch of secondaryMatches) {
      const existing = candidateByClient.get(secondaryMatch.clientId);
      if (!existing || secondaryMatch.confidenceScore > existing.confidenceScore) {
        candidateByClient.set(secondaryMatch.clientId, {
          clientId: secondaryMatch.clientId,
          clientName: secondaryMatch.clientName,
          confidenceScore: secondaryMatch.confidenceScore,
          reason: secondaryMatch.reason,
          matchedDomain: secondaryMatch.matchedDomain,
        });
      }
    }

    const fuzzyMatches = findFuzzyClientCandidates(mapped.display_name, fuzzyClients);
    for (const fuzzyMatch of fuzzyMatches) {
      const existing = candidateByClient.get(fuzzyMatch.clientId);
      if (!existing || fuzzyMatch.confidenceScore > existing.confidenceScore) {
        candidateByClient.set(fuzzyMatch.clientId, {
          clientId: fuzzyMatch.clientId,
          clientName: fuzzyMatch.clientName,
          confidenceScore: fuzzyMatch.confidenceScore,
          reason: fuzzyMatch.reason,
          autoMatch: false,
        });
      }
    }

    const candidates = Array.from(candidateByClient.values()).sort(
      (a, b) => b.confidenceScore - a.confidenceScore
    );

    if (candidates.length > 0) {
      fuzzyCandidates.push({
        ...tenantPreview,
        candidates,
      });
    } else {
      unmatched.push(tenantPreview);
    }
  }

  return {
    autoMatched,
    fuzzyCandidates,
    unmatched,
  };
}
