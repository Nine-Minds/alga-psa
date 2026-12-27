import knex from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { createTicketRelationshipSqlAdapter } from '../clientScopeSqlAdapters';
import { assertBundleRuleCatalogInput } from '../bundles/catalog';
import { compileRelationshipTemplateSql, evaluateRelationshipTemplate } from './relationshipTemplates';
import type { AuthorizationSubject } from './contracts';

const template = 'readable_via_service_request_submission';
const subject: AuthorizationSubject = { tenant: 'tenant', userId: 'client', userType: 'client' };

describe('service request submission ticket relationship', () => {
  it('admits only an explicit true for both ticket actions', () => {
    for (const action of ['read', 'update'] as const) {
      const input = { subject, resource: { type: 'ticket' as const, action } };
      expect(evaluateRelationshipTemplate(template, input)).toBe(false);
      for (const flag of [undefined, false, true]) {
        expect(evaluateRelationshipTemplate(template, { ...input, record: { readableViaServiceRequestSubmission: flag } }))
          .toBe(flag === true);
      }
    }
  });

  it('delegates SQL to the adapter and refuses a missing adapter hook', async () => {
    const db = knex({ client: 'pg' });
    try {
      const delegate = vi.fn();
      const ctx = { subject, adapter: { applyReadableViaServiceRequestSubmission: delegate } };
      const query = db('tickets');
      compileRelationshipTemplateSql(query, template, ctx);
      expect(delegate).toHaveBeenCalledWith(query, ctx);

      const denied = db('tickets');
      compileRelationshipTemplateSql(denied, template, { subject, adapter: {} });
      expect(denied.toSQL().sql).toContain('where 1 = 0');

      const missingScope = db('tickets as t');
      compileRelationshipTemplateSql(missingScope, template, { subject, adapter: createTicketRelationshipSqlAdapter() });
      expect(missingScope.toSQL().sql).toContain('where 1 = 0');
    } finally {
      await db.destroy();
    }
  });

  it('refuses the built-in grant in configurable bundles', () => {
    expect(() => assertBundleRuleCatalogInput({ templateKey: template })).toThrow('Unsupported authorization template');
  });
});
