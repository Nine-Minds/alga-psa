import { describe, expect, it } from 'vitest';

import {
  SEARCH_OBJECT_TYPES,
  type AclMetadata,
  type SearchDoc,
  type SearchObjectType,
} from '@alga-psa/types';
import {
  SEARCH_CLIENT_RESOURCES,
  SEARCH_TYPE_POLICY,
  SEARCH_TYPE_RESOURCE,
  STRICT_CLIENT_SCOPE_OBJECT_TYPES,
  TYPE_REQUIRED_PERMISSION,
  type SearchTypePolicy,
} from '@alga-psa/search/policy';
import { registeredSearchVisibilityVerifiers } from '@alga-psa/search/acl';
import { BACKFILL_CLIENT_SCOPE_OBJECT_TYPES, CLIENT_SCOPE_SOURCES } from '@alga-psa/search/clientScope';

function exhaustiveSearchTypeLabel(type: SearchObjectType): string {
  switch (type) {
    case 'client':
    case 'contact':
    case 'user':
    case 'ticket':
    case 'ticket_comment':
    case 'project':
    case 'project_phase':
    case 'project_task':
    case 'project_task_comment':
    case 'asset':
    case 'sales_order':
    case 'purchase_order':
    case 'stock_unit':
    case 'invoice':
    case 'invoice_item':
    case 'invoice_annotation':
    case 'contract':
    case 'client_contract':
    case 'document':
    case 'kb_article':
    case 'service_catalog':
    case 'service_request_submission':
    case 'service_request_definition':
    case 'workflow_task':
    case 'interaction':
    case 'schedule_entry':
    case 'time_entry':
    case 'board':
    case 'category':
    case 'tag':
    case 'status':
      return type;
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
}

describe('SearchObjectType exhaustiveness', () => {
  it('T011 covers all 31 app-wide search object types with an exhaustive switch', () => {
    const labels = SEARCH_OBJECT_TYPES.map(exhaustiveSearchTypeLabel);

    expect(SEARCH_OBJECT_TYPES).toHaveLength(31);
    expect(new Set(SEARCH_OBJECT_TYPES)).toHaveProperty('size', 31);
    expect(labels).toEqual([...SEARCH_OBJECT_TYPES]);
  });

  it('T012 requires SearchDoc ACL metadata and exposes every denormalized ACL hint', () => {
    const acl = {
      visibleToUserIds: ['user-1'],
      visibleToRoles: ['technician'],
      isInternalOnly: true,
      isPrivate: true,
      clientScopeId: 'client-1',
      requiredPermission: 'ticket:read',
    } satisfies AclMetadata;
    const doc = {
      tenant: 'tenant-1',
      objectType: 'ticket',
      objectId: 'ticket-1',
      title: 'Ticket',
      url: '/msp/tickets/ticket-1',
      acl,
      sourceUpdatedAt: new Date('2026-05-13T00:00:00.000Z'),
    } satisfies SearchDoc;

    // @ts-expect-error SearchDoc rows must always carry explicit ACL metadata.
    const missingAclDoc: SearchDoc = {
      tenant: 'tenant-1',
      objectType: 'ticket',
      objectId: 'ticket-1',
      title: 'Ticket',
      url: '/msp/tickets/ticket-1',
      sourceUpdatedAt: new Date('2026-05-13T00:00:00.000Z'),
    };

    expect(doc.acl).toEqual(acl);
    expect(missingAclDoc).toBeDefined();
  });

  it('T001 enforces SEARCH_TYPE_POLICY exhaustiveness and derived-list parity across all search object types', () => {
    const policyKeys = Object.keys(SEARCH_TYPE_POLICY).sort();
    expect(policyKeys).toEqual([...SEARCH_OBJECT_TYPES].sort());

    // Derived strict client-scope list equals every `ownership: 'client-owned'` policy entry.
    const expectedStrict = SEARCH_OBJECT_TYPES.filter(
      (type) => SEARCH_TYPE_POLICY[type].ownership === 'client-owned',
    );
    expect([...STRICT_CLIENT_SCOPE_OBJECT_TYPES].sort()).toEqual([...expectedStrict].sort());

    // Derived resource map equals every non-'none' policy entry; 'none' entries must explain why.
    const expectedResources = Object.fromEntries(
      SEARCH_OBJECT_TYPES
        .filter((type) => SEARCH_TYPE_POLICY[type].resource !== 'none')
        .map((type) => [type, SEARCH_TYPE_POLICY[type].resource]),
    );
    expect(SEARCH_TYPE_RESOURCE).toEqual(expectedResources);
    for (const type of SEARCH_OBJECT_TYPES) {
      if (SEARCH_TYPE_POLICY[type].resource === 'none') {
        expect(SEARCH_TYPE_POLICY[type].resourceReason?.trim().length).toBeGreaterThan(0);
      }
    }

    // Invoice family maps to 'invoice', is client-owned, and is denied to portal principals by default.
    for (const invoiceType of ['invoice', 'invoice_item', 'invoice_annotation'] as const) {
      expect(SEARCH_TYPE_POLICY[invoiceType].resource).toBe('invoice');
      expect(SEARCH_TYPE_POLICY[invoiceType].ownership).toBe('client-owned');
      expect(SEARCH_TYPE_POLICY[invoiceType].portal.allowed).toBe(false);
    }

    // Asset and schedule_entry are client-owned; project_task_comment is excluded from client portal.
    expect(SEARCH_TYPE_POLICY.asset.ownership).toBe('client-owned');
    expect(SEARCH_TYPE_POLICY.schedule_entry.ownership).toBe('client-owned');
    expect(SEARCH_TYPE_POLICY.project_task_comment.portal.allowed).toBe(false);

    // Derived SEARCH_CLIENT_RESOURCES matches unique non-'none' resources.
    expect([...SEARCH_CLIENT_RESOURCES].sort()).toEqual(
      [...new Set(Object.values(SEARCH_TYPE_RESOURCE))].sort(),
    );

    // Derived TYPE_REQUIRED_PERMISSION matches every policy entry's permission gate.
    expect(Object.keys(TYPE_REQUIRED_PERMISSION).sort()).toEqual([...SEARCH_OBJECT_TYPES].sort());
    for (const type of SEARCH_OBJECT_TYPES) {
      expect(TYPE_REQUIRED_PERMISSION[type]).toEqual(SEARCH_TYPE_POLICY[type].permission);
    }

    // Every SearchObjectType has a registered visibility verifier (no unauthored types).
    expect([...registeredSearchVisibilityVerifiers()].sort()).toEqual([...SEARCH_OBJECT_TYPES].sort());

    // Every client-owned type is covered by CLIENT_SCOPE_SOURCES and BACKFILL_CLIENT_SCOPE_OBJECT_TYPES.
    expect(Object.keys(CLIENT_SCOPE_SOURCES).sort()).toEqual([...STRICT_CLIENT_SCOPE_OBJECT_TYPES].sort());
    expect([...BACKFILL_CLIENT_SCOPE_OBJECT_TYPES].sort()).toEqual([...STRICT_CLIENT_SCOPE_OBJECT_TYPES].sort());

    // Compile-time check: omitting any SearchObjectType from Record<SearchObjectType, SearchTypePolicy> must fail tsc.
    // @ts-expect-error Partial policy record omitting SearchObjectType entries must not satisfy exhaustive registry type.
    const incompleteRegistry: Record<SearchObjectType, SearchTypePolicy> = {
      ticket: SEARCH_TYPE_POLICY.ticket,
    };
    expect(incompleteRegistry.ticket).toBeDefined();
  });
});
