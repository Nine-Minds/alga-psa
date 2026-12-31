import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerBuiltinRuleResolver,
  unregisterBuiltinRuleResolver,
} from '@alga-psa/authorization/kernel';

const state = vi.hoisted(() => ({
  associations: [] as Array<{ document_id: string; entity_id: string; entity_type: string }>,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => {
      let entityTypeFilter: string[] | undefined;
      const rows = () => {
        if (table !== 'document_associations') return Promise.resolve([]);
        return Promise.resolve(
          entityTypeFilter
            ? state.associations.filter((a) => entityTypeFilter!.includes(a.entity_type))
            : state.associations,
        );
      };
      const query: any = {
        where: (arg: unknown) => {
          if (arg && typeof arg === 'object' && 'entity_type' in (arg as Record<string, unknown>)) {
            entityTypeFilter = [String((arg as Record<string, unknown>).entity_type)];
          }
          return query;
        },
        whereIn: (column: string, values: string[]) => {
          if (column === 'entity_type') entityTypeFilter = values;
          return query;
        },
        orderBy: () => query,
        modify: () => query,
        select: () => query,
        first: async () => undefined,
        then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
          rows().then(resolve, reject),
      };
      return query;
    },
  }),
}));

vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: async () => [],
}));
vi.mock('../ticketCommentAttachments', () => ({
  canReadCommentAttachment: async () => true,
  isPublicAttachmentComment: async () => false,
}));

import {
  authorizeAndRedactDocuments,
  authorizeDocumentsWithRedactions,
} from '../documentAuthorization';

const RESOLVER_ID = 'test-per-client-doc-redaction';
const trx = {} as any;
const user = { user_id: 'u-doc-1', user_type: 'internal', roles: [{ role_id: 'r1' }] } as any;

describe('authorizeDocumentsWithRedactions per-document redaction isolation', () => {
  beforeEach(() => {
    state.associations = [
      { document_id: 'doc-a', entity_id: 'client-a', entity_type: 'client' },
      { document_id: 'doc-b', entity_id: 'client-b', entity_type: 'client' },
    ];
    registerBuiltinRuleResolver({
      id: RESOLVER_ID,
      baseline: 'open',
      appliesTo: (input) => input.subject.userId === 'u-doc-1',
      resolveRules: () => [],
      closedFields: (input) =>
        input.record?.clientId === 'client-b' ? ['content', 'documents.content'] : [],
    });
  });

  afterEach(() => {
    unregisterBuiltinRuleResolver(RESOLVER_ID);
  });

  it('returns exact per-document redactedFields (including prefixed aliases) without bleeding across clients', async () => {
    const docs = [
      { document_id: 'doc-a', document_name: 'Client A Runbook', content: 'clientAVisibleBody', created_by: 'u-doc-1', is_client_visible: true },
      { document_id: 'doc-b', document_name: 'Client B Runbook', content: 'clientBSecretBody', created_by: 'u-doc-1', is_client_visible: true },
    ] as any[];

    const withDecisions = await authorizeDocumentsWithRedactions(trx, 'tenant-1', user, docs);
    expect(withDecisions).toHaveLength(2);

    const entryA = withDecisions.find((e) => e.document.document_id === 'doc-a')!;
    const entryB = withDecisions.find((e) => e.document.document_id === 'doc-b')!;

    expect(entryA.redactedFields).toEqual([]);
    expect(entryA.document.content).toBe('clientAVisibleBody');

    expect(entryB.redactedFields).toEqual(['content', 'documents.content']);
    expect(Object.prototype.hasOwnProperty.call(entryB.document, 'content')).toBe(false);

    // authorizeAndRedactDocuments delegates to the same shared implementation.
    const plain = await authorizeAndRedactDocuments(trx, 'tenant-1', user, docs);
    expect(plain.map((d) => d.document_id)).toEqual(['doc-a', 'doc-b']);
    expect(plain[0]!.content).toBe('clientAVisibleBody');
    expect(Object.prototype.hasOwnProperty.call(plain[1]!, 'content')).toBe(false);
  });
});
