/** Task history omits redacted changes (never nulls them). The assignee name rides on `msp_assignee`, so every assignee-name alias hides it. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as any[], redactedFields: [] as string[] }));

vi.mock('@alga-psa/db', () => ({
  withTransaction: async (_db: any, work: any) => work({}),
  tenantDb: () => ({ table: () => {
    const builder: any = { where: () => builder, whereIn: () => builder, whereRaw: () => builder, orderBy: () => builder, limit: () => builder, select: async () => state.rows };
    return builder;
  } }),
}));
vi.mock('../projectTaskGate', () => ({ assertCoManagedProjectWorkServed: async () => undefined }));
vi.mock('../sharedWorkIdentity', async () => {
  const actual = await vi.importActual<typeof import('../sharedWorkIdentity')>('../sharedWorkIdentity');
  return { ...actual, snapshotCoManagedSessionActor: (actor: any) => actor };
});
vi.mock('../sharedWork', () => ({ withCoManagedSharedWork: async (_db: any, _actor: any, _resource: any, _action: string, work: any) =>
  work({ trx: {}, redactedFields: state.redactedFields }) }));

import { listCoManagedProjectTaskHistory } from '../projectTaskAudit';
import { coManagedAuditFieldAliases, expandCoManagedPolicyAliases, projectCoManagedActorAttribution, projectCoManagedChanges } from '../sharedWorkProjection';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const actor: any = { tenant: U(1), userId: U(2) };
const resource: any = { kind: 'project_task', tenant: U(3), id: U(4), relationshipId: U(5) };
const assignee = { from: U(90), to: U(91), kind: 'user', name: 'Alex MSP' };
const statusChange = { from: U(92), to: U(93), from_name: 'Open', to_name: 'In Progress' };
const changed = { msp_assignee: assignee, task_name: { from: 'a', to: 'b' } };
const statusAliases = ['status', 'status_name', 'status_id', 'selectedStatus', 'statuses', 'standard_statuses', 'custom_name', 'project_status_mappings'];

describe('projectCoManagedChanges', () => {
  it('expands shared assignment and organization dependencies into ticket and values paths', () => {
    const aliases = expandCoManagedPolicyAliases(['assignee_name', 'organization_name']);
    expect(aliases).toEqual(expect.arrayContaining(['assignee_name', 'values.assignee_name', 'tickets.assignee_name', 'organization_name', 'values.organization_name', 'tickets.organization_name']));
  });
  it('derives the assignee-name aliases for msp_assignee only', () => {
    expect(coManagedAuditFieldAliases('msp_assignee')).toEqual(expect.arrayContaining(['msp_assignee', 'values.msp_assignee', 'assignee_name', 'users', 'teams', 'assignee']));
    expect(coManagedAuditFieldAliases('task_name')).toEqual(expect.arrayContaining(['task_name', 'values.task_name', 'project_tasks.task_name']));
    expect(projectCoManagedChanges(['tasks.task_name'], changed)).toEqual({ msp_assignee: assignee });
  });
  it.each(['assignee_name', 'values.assignee_name', 'users', 'teams', 'assignee', 'msp_assignee', 'values.msp_assignee', '*', 'fields', 'fields.assignee_name'])(
    'omits msp_assignee when %s is redacted', redaction => {
      const result = projectCoManagedChanges([redaction], changed);
      expect('msp_assignee' in result).toBe(false);
    });
  it('keeps unrelated changes under assignee redactions and hides them by their own aliases', () => {
    expect(projectCoManagedChanges(['assignee_name'], changed).task_name).toEqual({ from: 'a', to: 'b' });
    const result = projectCoManagedChanges(['task_name'], changed);
    expect('task_name' in result).toBe(false);
    expect(result.msp_assignee).toEqual(assignee);
  });
  it('passes everything through with no redactions and tolerates empty data', () => {
    expect(projectCoManagedChanges([], changed)).toEqual(changed);
    expect(projectCoManagedChanges([], null)).toEqual({});
  });
  it('masks history actor display labels under their current reader aliases', () => {
    const details = { actor_display_name: 'Sam Tech', actor_organization_name: 'Partner Co' };
    expect(projectCoManagedActorAttribution([], details)).toEqual({ authorName: 'Sam Tech', organizationName: 'Partner Co' });
    expect(projectCoManagedActorAttribution(['users'], details)).toEqual({ authorName: '', organizationName: 'Partner Co' });
    expect(projectCoManagedActorAttribution(['tenants'], details)).toEqual({ authorName: 'Sam Tech', organizationName: '' });
    expect(projectCoManagedActorAttribution(['users', 'tenants'], details)).toEqual({ authorName: '', organizationName: '' });
    expect(projectCoManagedActorAttribution(['values.actor_display_name'], details).authorName).toBe('');
    expect(projectCoManagedActorAttribution(['values.organization_name'], details).organizationName).toBe('');
    expect(projectCoManagedActorAttribution(['values.organizationName'], details).organizationName).toBe('');
  });
});

describe('listCoManagedProjectTaskHistory', () => {
  beforeEach(() => {
    state.redactedFields = [];
    state.rows = [{ audit_id: U(7), timestamp: '2026-01-02T03:04:05Z', operation: 'co_managed_project_task_assignment', changed_data: { msp_assignee: assignee },
      details: { actor_display_name: 'Sam', actor_organization_name: 'MSP Co' } }];
  });
  it('with no redactions returns {kind, name} only, with no user ids', async () => {
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry.changes).toEqual({ msp_assignee: { kind: 'user', name: 'Alex MSP' } });
    expect(JSON.stringify(entry)).not.toContain(U(91));
  });
  it.each(statusAliases)('omits status mapping audit values when %s is redacted', async redaction => {
    state.rows = [{ audit_id: U(7), timestamp: '2026-01-02T03:04:05Z', operation: 'co_managed_project_task_update',
      changed_data: { project_status_mapping_id: statusChange }, details: { actor_display_name: 'Sam', actor_organization_name: 'MSP Co' } }];
    state.redactedFields = [redaction];
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry.changes).toEqual({});
    expect(JSON.stringify(entry)).not.toContain(U(92));
    expect(JSON.stringify(entry)).not.toContain(U(93));
  });
  it('keeps an unredacted status mapping audit entry visible', async () => {
    state.rows = [{ audit_id: U(7), timestamp: '2026-01-02T03:04:05Z', operation: 'co_managed_project_task_update',
      changed_data: { project_status_mapping_id: statusChange }, details: { actor_display_name: 'Sam', actor_organization_name: 'MSP Co' } }];
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry.changes).toEqual({ project_status_mapping_id: statusChange });
  });
  it.each([['assignee_name'], ['users']])('omits msp_assignee for a reader with %s redacted but keeps the header', async redaction => {
    state.redactedFields = [redaction];
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry).toMatchObject({ auditId: U(7), operation: 'co_managed_project_task_assignment', organizationName: 'MSP Co', changes: {} });
    expect(JSON.stringify(entry)).not.toContain('Alex MSP');
  });
  it('applies bundled redactions tightened after the audit snapshot was written', async () => {
    const [unredacted] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(unredacted).toMatchObject({ authorName: 'Sam', organizationName: 'MSP Co', changes: { msp_assignee: { kind: 'user', name: 'Alex MSP' } } });

    state.redactedFields = ['assignee_name', 'users', 'tenants'];
    const [redacted] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(redacted).toMatchObject({ auditId: U(7), authorName: '', organizationName: '', changes: {} });
    expect(JSON.stringify(redacted)).not.toMatch(/Alex MSP|Sam|MSP Co/);
  });
  it.each(['values.actor_display_name', 'values.organization_name'])('projects history attribution for %s from the reader policy', async redaction => {
    const storedDetails = structuredClone(state.rows[0].details);
    const [visible] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(visible.authorName).toBe('Sam');
    expect(visible.organizationName).toBe('MSP Co');

    state.redactedFields = [redaction];
    const [projected] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(projected.authorName).toBe(redaction === 'values.actor_display_name' ? '' : 'Sam');
    expect(projected.organizationName).toBe(redaction === 'values.organization_name' ? '' : 'MSP Co');
    expect(state.rows[0].details).toEqual(storedDetails);
  });
  it.each(['project_tasks', 'co_managed_project_task_references'])('masks qualified history dependencies under %s', async namespace => {
    const visible = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(visible[0].changes.msp_assignee).toBeDefined();
    state.redactedFields = [`${namespace}.assignee_name`, `${namespace}.organization_name`];
    const [hidden] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(hidden.changes).toEqual({});
    expect(hidden.organizationName).toBe('');
    expect(hidden.authorName).toBe('Sam');
  });
  it.each(['project_tasks.organization_name', 'co_managed_project_task_references.organization_name'])('masks history organization independently under %s', async alias => {
    state.redactedFields = [alias];
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry.organizationName).toBe('');
    expect(entry.authorName).toBe('Sam');
    expect(entry.changes.msp_assignee).toEqual({ kind: 'user', name: 'Alex MSP' });
  });
  it.each(['taskName', 'values.taskName', 'co_managed_project_task_references.task_name'])('omits historical task names under %s', async alias => {
    state.rows[0].changed_data = { task_name: { from: 'Secret old task', to: 'Secret new task' } };
    state.redactedFields = [alias];
    const [entry] = await listCoManagedProjectTaskHistory({} as any, actor, resource);
    expect(entry.changes).toEqual({});
    expect(JSON.stringify(entry)).not.toContain('Secret');
  });
  it.each([['*'], ['tasks'], ['project_tasks']])('denies the whole history when the task resource is redacted (%s)', async redaction => {
    state.redactedFields = [redaction];
    await expect(listCoManagedProjectTaskHistory({} as any, actor, resource)).rejects.toThrow();
  });
});
