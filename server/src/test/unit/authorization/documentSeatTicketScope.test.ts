import knexFactory from 'knex';
import { describe, expect, it } from 'vitest';
import { createDocumentRelationshipSqlAdapter } from '@shared/lib/documentAuthorization';

// The SQL facet of the seat resolver's ticket guards, as the document adapter maps it (S31, F076).
const knex = knexFactory({ client: 'pg' });
const adapter = createDocumentRelationshipSqlAdapter({ documentAlias: 'd' });
const sql = (quantifier: 'every' | 'some', scope = { clientIds: ['c1'], boardIds: ['b1', 'b2'] }) => {
  const builder = knex('documents as d');
  adapter.applyAttachedTickets!(builder, scope, quantifier);
  return builder.toSQL().toNative();
};

describe('document adapter: tickets a document is attached to', () => {
  it('`some`: an association to a ticket whose client and board are both in scope', () => {
    const { sql: text, bindings } = sql('some');
    expect(text).toContain('exists (select 1 from "document_associations" as "scope_dt" inner join "tickets" as "t"');
    expect(text).toContain('"t"."tenant" = "scope_dt"."tenant" and "t"."ticket_id" = "scope_dt"."entity_id"');
    expect(text).toContain('"scope_dt"."tenant" = "d"."tenant"');
    expect(text).toContain('"scope_dt"."document_id" = "d"."document_id"');
    expect(text).toContain(`"scope_dt"."entity_type" = $`);
    expect(text).toContain('coalesce(t.client_id::text = any($');
    expect(text).not.toContain('not coalesce');
    expect(bindings).toContain('ticket');
    expect(bindings).toContainEqual(['c1']);
    expect(bindings).toContainEqual(['b1', 'b2']);
  });

  it('`every`: no association to a ticket outside the scope; a ticket with no board counts as outside', () => {
    const { sql: text } = sql('every');
    expect(text).toContain('not exists (select 1 from "document_associations" as "scope_dt"');
    // `not coalesce(.., false)`: a null board is outside the scope instead of unknown (which would let it through).
    expect(text).toContain('not coalesce(t.client_id::text = any($');
  });

  it('an empty scope: nothing is in scope, so `some` matches no row and `every` admits only a document attached to no ticket', () => {
    const { bindings } = sql('some', { clientIds: [], boardIds: [] });
    expect(bindings).toContainEqual([]);
  });
});

describe('document adapter: audience column and attached project tasks (S6)', () => {
  const taskSql = (projectIds: string[], a = adapter) => {
    const builder = knex('documents as d');
    a.applyAttachedProjectTasks!(builder, projectIds);
    return builder.toSQL().toNative();
  };

  it('maps the audience column to documents.audience', () => {
    expect(adapter.audienceColumn).toBe('d.audience');
  });

  it('is NOT EXISTS over an attached task through tasks, phases and projects, tenant-matched at every join', () => {
    const { sql: text, bindings } = taskSql(['p1', 'p2']);
    expect(text).toContain('not exists (select 1 from "document_associations" as "scope_dp" inner join "project_tasks" as "scope_pt"');
    expect(text).toContain('"scope_pt"."tenant" = "scope_dp"."tenant" and "scope_pt"."task_id" = "scope_dp"."entity_id"');
    expect(text).toContain('inner join "project_phases" as "scope_pp" on "scope_pp"."tenant" = "scope_pt"."tenant" and "scope_pp"."phase_id" = "scope_pt"."phase_id"');
    expect(text).toContain('inner join "projects" as "scope_p" on "scope_p"."tenant" = "scope_pp"."tenant" and "scope_p"."project_id" = "scope_pp"."project_id"');
    expect(text).toContain('"scope_dp"."tenant" = "d"."tenant"');
    expect(text).toContain('"scope_dp"."document_id" = "d"."document_id"');
    // An unresolved project is outside the list, not unknown.
    expect(text).toContain('not coalesce(scope_pp.project_id::text = any($');
    expect(bindings).toContain('project_task');
    expect(bindings).toContainEqual(['p1', 'p2']);
  });

  it('an empty list is bound as an empty array, so every attached task is outside it', () => {
    expect(taskSql([]).bindings).toContainEqual([]);
  });

  it('pins every relation to the tenant when one is given', () => {
    const tenant = '00000000-0000-0000-0000-0000000000aa';
    const pinned = createDocumentRelationshipSqlAdapter({ documentAlias: 'd', tenant });
    const builder = knex('documents as d');
    pinned.applyAttachedProjectTasks!(builder, ['p1']);
    const text = builder.toString();
    for (const alias of ['scope_dp', 'scope_pt', 'scope_pp', 'scope_p']) expect(text).toContain(`"${alias}"."tenant" = '${tenant}'`);
  });
});

// Production runs on Citus, which plans a query on one shard only when every relation is visibly restricted to the
// same tenant value. A seat's document list put these subqueries under an OR beside a NOT EXISTS, Citus could not
// carry the `tenant = d.tenant` correlation into them, and the list failed with "complex joins are only supported
// when all distributed tables are co-located and joined on their distribution columns". Given the tenant, the adapter
// pins every subquery relation to it as a constant as well.
describe('document adapter: tenant pinned in every subquery (Citus single-shard planning)', () => {
  const tenant = '00000000-0000-0000-0000-0000000000aa';
  const pinned = createDocumentRelationshipSqlAdapter({ documentAlias: 'd', tenant });
  const render = (apply: (builder: ReturnType<typeof knex>) => void) => {
    const builder = knex('documents as d').where('d.tenant', tenant);
    apply(builder);
    return builder.toString();
  };
  const pinOf = (alias: string) => `"${alias}"."tenant" = '${tenant}'`;

  it('pins the attached-ticket subqueries, both quantifiers', () => {
    for (const quantifier of ['some', 'every'] as const) {
      const text = render((builder) => pinned.applyAttachedTickets!(builder, { clientIds: ['c1'], boardIds: ['b1'] }, quantifier));
      expect(text).toContain(pinOf('scope_dt'));
      expect(text).toContain(pinOf('t'));
    }
  });

  it('pins the association and every record it may point at in the client clause', () => {
    const text = render((builder) => pinned.applyClients!(builder, ['3ab97911-b302-435d-a978-95288a8c79de']));
    expect(text).toContain(pinOf('scope_da'));
    expect(text).toContain(pinOf('scope_media'));
    expect(text).toContain(pinOf('scope_call'));
    expect(text).toContain('"scope_media"."document_id" = "d"."document_id"');
    expect(text).toContain('(coalesce(scope_call.matched_client_id, scope_call_contact.client_id) = any(');
    expect(text).toContain(pinOf('scope_call_interaction'));
    expect(text).toContain(pinOf('scope_call_contact'));
    // One pin per resolver kind (client, contact, ticket, asset, contract, ...), each on that kind's record.
    const kinds = text.match(/"scope_da"\."entity_type" = '/g)?.length ?? 0;
    expect(kinds).toBeGreaterThan(5);
    expect(text.split(pinOf('p0')).length - 1).toBe(kinds);
  });

  it('pins the user, team, published-parent and owner subqueries', () => {
    expect(render((builder) => pinned.applyAssignedUsers!(builder, ['u1']))).toContain(pinOf('scope_assigned'));
    expect(render((builder) => pinned.applyTeams!(builder, ['t1']))).toContain(pinOf('scope_team'));
    const parent = render((builder) => pinned.applyReadableViaPublishedParent!(builder));
    expect(parent).toContain(pinOf('scope_parent'));
    expect(parent).toContain(pinOf('scope_kb'));
    const owner = render((builder) => pinned.applyOwnerUsers!(builder, ['u1']));
    expect(owner).toContain(pinOf('scope_owner'));
    expect(owner).toContain(pinOf('scope_no_owner'));
  });

  it('checks the contact owner’s current client against the call when listing documents', () => {
    const contact = createDocumentRelationshipSqlAdapter({ documentAlias: 'd', tenant, contactId: 'contact' });
    const text = render(builder => contact.applyOwnerUsers!(builder, ['user']));
    expect(text).toContain(pinOf('owner_contact'));
    expect(text).toContain('(coalesce(scope_call.matched_client_id, scope_call_contact.client_id) in (select "client_id" from "contacts" as "owner_contact"');
  });

  it('maps a merged client to its survivor before comparing it with the scope', () => {
    const merged = createDocumentRelationshipSqlAdapter({ documentAlias: 'd', tenant, mergedClients: new Map([['old', 'new']]) });
    const text = render(builder => merged.applyClients!(builder, ['new']));
    expect(text).toContain("when 'old'::uuid then 'new'::uuid else");
    expect(text).toContain("end) = any('{\"new\"}'::uuid[])) is not true");
  });

  it('adds no constant when no tenant is given (the correlation alone)', () => {
    const text = (() => {
      const builder = knex('documents as d');
      adapter.applyClients!(builder, ['c1']);
      adapter.applyAttachedTickets!(builder, { clientIds: ['c1'], boardIds: ['b1'] }, 'every');
      return builder.toString();
    })();
    expect(text).not.toMatch(/"(scope_da|scope_dt|t|p0)"\."tenant" = '/);
    expect(text).toContain('"scope_da"."tenant" = "d"."tenant"');
  });
});
