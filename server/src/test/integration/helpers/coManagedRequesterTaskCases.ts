/**
 * CM L4c: the requester task thread. A portal contact replies on a shared task without gaining internal
 * visibility, and the row they write is authored by a CONTACT (no user, no actor reference).
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureL3cDbEnv, connectL3cDb, cleanupL3cTenants, seedL3cProject } from './coManagedL3cFixture';
import { seedL4cWorld, type L4cWorld } from './coManagedTaskDisclosureCases';

interface Portal { userId: string; sessionId: string; contactId: string }

function noteText(note: string | null): string {
  if (!note) return '';
  try {
    return (JSON.parse(note) as Array<{ content?: Array<{ text?: string }> }>).flatMap(block => block.content ?? [])
      .map(part => part.text ?? '').join('');
  } catch {
    return note;
  }
}

async function grant(db: Knex, tenant: string, roleId: string, resource: string, action: string) {
  let permission = await db('permissions').where({ tenant, resource, action, client: true }).first();
  if (!permission) {
    permission = { tenant, permission_id: randomUUID(), resource, action, msp: false, client: true };
    await db('permissions').insert(permission);
  }
  await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
}

/** A client-portal login for a contact of the customer company, with its own client role. */
async function addPortalUser(db: Knex, w: L4cWorld, options: { permissions?: Array<[string, string]>; clientId?: string; tenant?: string; seededRole?: 'Admin' | 'User' } = {}): Promise<Portal> {
  const tenant = options.tenant ?? w.world.customer, userId = randomUUID(), contactId = randomUUID(), sessionId = randomUUID();
  // A seeded role is the tenant's real default client role as the catalog provisioned it: nothing is hand-granted.
  const seeded = options.seededRole ? await db('roles').where({ tenant, role_name: options.seededRole, client: true, msp: false }).first() : null;
  if (options.seededRole && !seeded) throw new Error(`seeded client ${options.seededRole} role missing`);
  const roleId = seeded?.role_id ?? randomUUID();
  await db('contacts').insert({ tenant, contact_name_id: contactId, full_name: 'Pat Requester', email: `${contactId.slice(0, 8)}@example.com`, client_id: options.clientId ?? (tenant === w.world.customer ? w.world.customerClientId : w.world.sponsorClientId) });
  await db('users').insert({ tenant, user_id: userId, username: `portal-${userId.slice(0, 8)}`, email: `${userId.slice(0, 8)}@example.com`, first_name: 'Pat', last_name: 'Requester',
    hashed_password: 'x', user_type: 'client', contact_id: contactId });
  if (!seeded) await db('roles').insert({ tenant, role_id: roleId, role_name: `Portal ${roleId.slice(0, 6)}`, msp: false, client: true });
  await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  if (!seeded) for (const [resource, action] of options.permissions ?? [['project', 'read'], ['project_task_comment', 'create']]) await grant(db, tenant, roleId, resource, action);
  await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, created_at: db.fn.now(), expires_at: db.raw("now() + interval '1 day'") });
  return { userId, sessionId, contactId };
}

async function visibleMapping(db: Knex, tenant: string, projectId: string, statusId: string, isVisible = true) {
  const id = randomUUID();
  await db('project_status_mappings').insert({ tenant, project_id: projectId, status_id: statusId,
    project_status_mapping_id: id, is_standard: false, is_visible: isVisible, display_order: isVisible ? 1 : 2 });
  return id;
}

export function registerCoManagedRequesterTaskCases() {
  describe('CM L4c requester task thread', () => {
    let db: Knex, w: L4cWorld, portal: Portal;
    const actorOf = (p: Portal) => ({ kind: 'session' as const, tenant: w.world.customer, userId: p.userId, sessionId: p.sessionId });
    const target = () => ({ projectId: w.project.projectId, taskId: w.taskId });
    const requester = () => import('@alga-psa/co-managed/requesterTaskConversation');

    beforeAll(async () => {
      vi.doMock('@alga-psa/core/secrets', () => ({
        getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
        getSecret: async (_n: string, e?: string, f = '') => (e ? process.env[e] : undefined) ?? f,
      }));
      configureL3cDbEnv();
      db = await connectL3cDb();
    }, 180_000);
    // Vitest shuffles cases. Give every case its own tenant world so comments,
    // relationship references, roles, and grants cannot become input to a sibling.
    beforeEach(async () => {
      w = await seedL4cWorld(db);
      await db('projects').where({ tenant: w.world.customer, project_id: w.project.projectId }).update({ client_portal_config: JSON.stringify({ show_tasks: true }) });
      const mapping = await visibleMapping(db, w.world.customer, w.project.projectId, w.world.statusId);
      await db('project_tasks').where({ tenant: w.world.customer, task_id: w.taskId }).update({ project_status_mapping_id: mapping });
      portal = await addPortalUser(db, w);
    }, 180_000);
    afterEach(async () => {
      await cleanupL3cTenants(w?.world.tenants ?? []);
      w = undefined as unknown as L4cWorld;
      portal = undefined as unknown as Portal;
    });
    afterAll(async () => {
      await db?.destroy().catch(() => undefined);
    });

    it('T006 and T007 apply the same contact scope and visible-status relation to listing, reading, and commenting', async () => {
      const { listRequesterSharedTaskIds, getRequesterTaskConversation, createRequesterTaskComment } = await requester();
      const { mutateCoManagedProjectTaskComment } = await import('@alga-psa/co-managed/projectTaskConversation');
      const tenant = w.world.customer;
      const group = randomUUID();
      const clientWide = await addPortalUser(db, w);
      const root = await mutateCoManagedProjectTaskComment(db, w.techActor, w.resource, {
        operationId: randomUUID(), kind: 'create', audience: 'requester',
        document: [{ type: 'paragraph', content: [{ type: 'text', text: 'Staff-started thread', styles: {} }] }],
      });
      const hiddenMapping = await visibleMapping(db, tenant, w.project.projectId, w.world.statusId, false);
      const hiddenTask = randomUUID();
      await db('project_tasks').insert({ tenant, task_id: hiddenTask, phase_id: w.project.phaseId,
        task_name: 'Hidden task', wbs_code: '1.1.99', project_status_mapping_id: hiddenMapping });
      await db('client_portal_visibility_groups').insert({ tenant, group_id: group, client_id: w.world.customerClientId,
        name: 'Contact projects', ticket_scope: 'client', project_scope: 'contact' });
      await db('client_portal_visibility_group_contacts').insert({ tenant, group_id: group, contact_name_id: portal.contactId });

      const create = (actor: Portal, taskId: string) => createRequesterTaskComment(db, actorOf(actor),
        { projectId: w.project.projectId, taskId }, { operationId: randomUUID(), text: 'Requester reply' });
      await expect(listRequesterSharedTaskIds(db, actorOf(portal), w.project.projectId)).rejects.toThrow();
      await expect(getRequesterTaskConversation(db, actorOf(portal), target())).rejects.toThrow();
      await expect(create(portal, w.taskId)).rejects.toThrow();

      expect(await listRequesterSharedTaskIds(db, actorOf(clientWide), w.project.projectId)).toEqual([w.taskId]);
      expect((await getRequesterTaskConversation(db, actorOf(clientWide), target())).items.map(item => item.commentId)).toContain(root.commentId);
      await expect(create(clientWide, w.taskId)).resolves.toHaveProperty('commentId');

      await db('projects').where({ tenant, project_id: w.project.projectId }).update({ contact_name_id: portal.contactId });
      for (const viewer of [portal, clientWide]) {
        const listed = await listRequesterSharedTaskIds(db, actorOf(viewer), w.project.projectId);
        expect(listed).toEqual([w.taskId]);
        for (const taskId of [w.taskId, hiddenTask]) {
          const admission = getRequesterTaskConversation(db, actorOf(viewer), { projectId: w.project.projectId, taskId });
          if (listed.includes(taskId)) await expect(admission).resolves.toHaveProperty('items');
          else await expect(admission).rejects.toThrow();
        }
        await expect(create(viewer, hiddenTask)).rejects.toThrow();
      }
    });

    it('a reply is authored by the contact: no user, no actor reference, a requester (non-internal) thread', async () => {
      const { createRequesterTaskComment } = await requester();
      const operationId = randomUUID();
      const created = await createRequesterTaskComment(db, actorOf(portal), target(), { operationId, text: 'Can you check this?' });
      const row = await db('project_task_comments').where({ tenant: w.world.customer, task_comment_id: created.commentId }).first();
      expect(row).toMatchObject({ user_id: null, actor_reference_id: null, contact_id: portal.contactId, author_kind: 'contact', author_type: 'client',
        actor_display_name: 'Pat Requester', actor_organization_name: 'Customer Co', collaboration_revision: 1 });
      const thread = await db('comment_threads').where({ tenant: w.world.customer, thread_id: row.thread_id }).first();
      expect(thread).toMatchObject({ collaboration_audience: 'requester', is_internal: false, project_task_id: w.taskId, ticket_id: null });
    });

    it('the contact sees requester threads only, never shared-IT or organization-private ones', async () => {
      const { getRequesterTaskConversation } = await requester();
      const { mutateCoManagedProjectTaskComment } = await import('@alga-psa/co-managed/projectTaskConversation');
      const body = (text: string) => ({ document: [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }] });
      const marker = randomUUID();
      for (const audience of ['requester', 'shared_it', 'organization_private'] as const) {
        await mutateCoManagedProjectTaskComment(db, w.techActor, w.resource, { operationId: randomUUID(), kind: 'create', audience, ...body(`${audience}-${marker}`) } as any);
      }
      const ownComment = await (await requester()).createRequesterTaskComment(db, actorOf(portal), target(), {
        operationId: randomUUID(), text: `requester-own-${marker}`,
      });
      const { items, canWrite } = await getRequesterTaskConversation(db, actorOf(portal), target());
      const notes = items.map(item => item.note ?? '');
      expect(canWrite).toBe(true);
      expect(notes.some(n => n.includes(`requester-${marker}`))).toBe(true);
      expect(notes.some(n => n.includes(`shared_it-${marker}`) || n.includes(`organization_private-${marker}`))).toBe(false);
      const own = items.find(item => item.commentId === ownComment.commentId);
      expect(own).toMatchObject({ authorKind: 'contact', isOwn: true });
      expect(items.find(item => (item.note ?? '').includes(`requester-${marker}`))).toMatchObject({ authorKind: 'user', isOwn: false });
    });

    it('isolates requester participation across contacts on the same client, including task deep links', async () => {
      const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
      const contactB = await addPortalUser(db, w);
      const threadA = await createRequesterTaskComment(db, actorOf(portal), target(), {
        operationId: randomUUID(), text: 'Private thread from contact A',
      });
      const messageA = await createRequesterTaskComment(db, actorOf(portal), target(), {
        operationId: randomUUID(), text: 'Follow-up from contact A', parent: { threadId: threadA.threadId, commentId: threadA.commentId },
      });

      // Resolving ?taskId= uses this same server read action with the linked task locator.
      // A shared task is visible to both contacts, while its conversation remains participant-scoped.
      const linkedScreenB = await getRequesterTaskConversation(db, actorOf(contactB), target());
      expect(linkedScreenB.items).toEqual([]);
      await expect(createRequesterTaskComment(db, actorOf(contactB), target(), {
        operationId: randomUUID(), text: 'Attempt against A thread',
        parent: { threadId: threadA.threadId, commentId: threadA.commentId },
      })).rejects.toThrow();
      expect(await db('project_task_comments').where({ tenant: w.world.customer, task_comment_id: messageA.commentId }).first('task_comment_id'))
        .toMatchObject({ task_comment_id: messageA.commentId });
      expect(Number((await db('project_task_comments').where({ tenant: w.world.customer, thread_id: threadA.threadId }).count('* as n').first())!.n))
        .toBe(2);

      const threadB = await createRequesterTaskComment(db, actorOf(contactB), target(), {
        operationId: randomUUID(), text: 'Private thread from contact B',
      });
      const replyB = await createRequesterTaskComment(db, actorOf(contactB), target(), {
        operationId: randomUUID(), text: 'Follow-up from contact B', parent: { threadId: threadB.threadId, commentId: threadB.commentId },
      });
      expect((await getRequesterTaskConversation(db, actorOf(contactB), target())).items.map(item => noteText(item.note)))
        .toEqual(expect.arrayContaining(['Private thread from contact B', 'Follow-up from contact B']));
      expect((await getRequesterTaskConversation(db, actorOf(portal), target())).items.map(item => noteText(item.note)))
        .toEqual(expect.arrayContaining(['Private thread from contact A', 'Follow-up from contact A']));
      expect(replyB.threadId).toBe(threadB.threadId);
    });

    it('keeps staff-started requester threads open until a contact joins, then scopes them to that contact', async () => {
      const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
      const contactB = await addPortalUser(db, w);
      const { mutateCoManagedProjectTaskComment } = await import('@alga-psa/co-managed/projectTaskConversation');
      const staffRoot = await mutateCoManagedProjectTaskComment(db, w.techActor, w.resource, {
        operationId: randomUUID(), kind: 'create', audience: 'requester',
        document: [{ type: 'paragraph', content: [{ type: 'text', text: 'Staff started this requester thread', styles: {} }] }],
      } as any);

      // The L4c exception lets either otherwise-authorized portal contact see a staff-only thread.
      expect((await getRequesterTaskConversation(db, actorOf(portal), target())).items.map(item => item.commentId))
        .toContain(staffRoot.commentId);
      expect((await getRequesterTaskConversation(db, actorOf(contactB), target())).items.map(item => item.commentId))
        .toContain(staffRoot.commentId);

      await createRequesterTaskComment(db, actorOf(portal), target(), {
        operationId: randomUUID(), text: 'Contact A joined', parent: { threadId: staffRoot.threadId, commentId: staffRoot.commentId },
      });
      expect((await getRequesterTaskConversation(db, actorOf(portal), target())).items.map(item => item.commentId))
        .toContain(staffRoot.commentId);
      expect((await getRequesterTaskConversation(db, actorOf(contactB), target())).items).toEqual([]);
      await expect(createRequesterTaskComment(db, actorOf(contactB), target(), {
        operationId: randomUUID(), text: 'Contact B cannot join A thread', parent: { threadId: staffRoot.threadId, commentId: staffRoot.commentId },
      })).rejects.toThrow();
    });

    it('is idempotent on the operation id and refuses a changed payload under the same id', async () => {
      const { createRequesterTaskComment, RequesterTaskCommentConflict } = await requester();
      const operationId = randomUUID();
      const first = await createRequesterTaskComment(db, actorOf(portal), target(), { operationId, text: 'once' });
      expect(await createRequesterTaskComment(db, actorOf(portal), target(), { operationId, text: 'once' })).toEqual(first);
      await expect(createRequesterTaskComment(db, actorOf(portal), target(), { operationId, text: 'twice' })).rejects.toBeInstanceOf(RequesterTaskCommentConflict);
      expect(Number((await db('project_task_comments').where({ tenant: w.world.customer, task_comment_id: operationId }).count('* as n').first())!.n)).toBe(1);
    });

    it('replies stay in the requester thread; a parent in an internal thread is refused', async () => {
      const { createRequesterTaskComment } = await requester();
      const { mutateCoManagedProjectTaskComment } = await import('@alga-psa/co-managed/projectTaskConversation');
      const root = await createRequesterTaskComment(db, actorOf(portal), target(), { operationId: randomUUID(), text: 'root' });
      const reply = await createRequesterTaskComment(db, actorOf(portal), target(), { operationId: randomUUID(), text: 'reply', parent: { threadId: root.threadId, commentId: root.commentId } });
      expect(reply.threadId).toBe(root.threadId);
      expect((await db('comment_threads').where({ tenant: w.world.customer, thread_id: root.threadId }).first()).reply_count).toBe(1);
      const internal = await mutateCoManagedProjectTaskComment(db, w.techActor, w.resource, { operationId: randomUUID(), kind: 'create', audience: 'shared_it',
        document: [{ type: 'paragraph', content: [{ type: 'text', text: 'internal', styles: {} }] }] } as any);
      await expect(createRequesterTaskComment(db, actorOf(portal), target(), { operationId: randomUUID(), text: 'sneak',
        parent: { threadId: internal.threadId, commentId: internal.commentId } })).rejects.toThrow();
    });

    describe('catalog-seeded co_managed roles and shared-work scope', () => {
      it('a seeded client User role (no hand grants) can read AND post; and no psa client role gained project_task_comment:create', async () => {
        const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
        for (const roleName of ['User', 'Admin'] as const) {
          const seeded = await addPortalUser(db, w, { seededRole: roleName });
          const screen = await getRequesterTaskConversation(db, actorOf(seeded), target());
          expect(screen.canWrite).toBe(true);
          const created = await createRequesterTaskComment(db, actorOf(seeded), target(), { operationId: randomUUID(), text: `seeded ${roleName}` });
          expect(created.commentId).toBeTruthy();
        }
        // DO-NOT-PORT #27: the sponsor (psa) tenant's client roles never receive it from the catalog.
        const psaRows = await db('permissions as p').join('role_permissions as rp', function () { this.on('rp.tenant', 'p.tenant').andOn('rp.permission_id', 'p.permission_id'); })
          .where({ 'p.tenant': w.world.sponsor, 'p.resource': 'project_task_comment', 'p.action': 'create', 'p.client': true }).select('rp.role_id');
        expect(psaRows).toEqual([]);
      });

      it('a sponsor (psa) contact is denied its own native project; a task with an active reference is admitted, an unreferenced one is not', async () => {
        const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
        const { listRequesterSharedTaskIds } = await requester();
        const sponsorUser = await addPortalUser(db, w, { tenant: w.world.sponsor, permissions: [['project', 'read'], ['project_task_comment', 'create']] });
        const sponsorActor = { kind: 'session' as const, tenant: w.world.sponsor, userId: sponsorUser.userId, sessionId: sponsorUser.sessionId };
        // The sponsor's own NATIVE project (not shared, no co-management reference).
        const native = { projectId: randomUUID(), phaseId: randomUUID(), taskA: randomUUID(), taskB: randomUUID() };
        const statusId = randomUUID();
        await db('statuses').insert({ tenant: w.world.sponsor, status_id: statusId, name: 'Open', status_type: 'project', item_type: 'project', order_number: 1 });
        await db('projects').insert({ tenant: w.world.sponsor, project_id: native.projectId, project_name: 'Native', status: statusId, wbs_code: 'N1', client_id: w.world.sponsorClientId,
          project_number: `N-${native.projectId.slice(0, 8)}`, client_portal_config: JSON.stringify({ show_tasks: true }) });
        await db('project_phases').insert({ tenant: w.world.sponsor, phase_id: native.phaseId, project_id: native.projectId, phase_name: 'P', status: 'open', order_number: 1, wbs_code: 'N1.1' });
        const mapping = await visibleMapping(db, w.world.sponsor, native.projectId, statusId);
        for (const [id, n] of [[native.taskA, 'N1.1.1'], [native.taskB, 'N1.1.2']]) {
          await db('project_tasks').insert({ tenant: w.world.sponsor, task_id: id, phase_id: native.phaseId, task_name: n, wbs_code: n, project_status_mapping_id: mapping });
        }
        const nativeTarget = (taskId: string) => ({ projectId: native.projectId, taskId });
        await expect(getRequesterTaskConversation(db, sponsorActor, nativeTarget(native.taskA))).rejects.toThrow();
        await expect(createRequesterTaskComment(db, sponsorActor, nativeTarget(native.taskA), { operationId: randomUUID(), text: 'no' })).rejects.toThrow();
        expect(await listRequesterSharedTaskIds(db, sponsorActor, native.projectId)).toEqual([]);

        // A live reference (this workspace is served by `customer` for the test) admits exactly the referenced task.
        const relationshipId = randomUUID();
        await db('co_management_relationships').insert({ tenant: w.world.sponsor, relationship_id: relationshipId, sponsor_tenant: w.world.customer,
          sponsor_client_id: w.world.customerClientId, state: 'active', visibility_mode: 'board_scope', accepted_by: w.world.customerStaff.userId, accepted_at: db.fn.now() });
        const referenceId = randomUUID();
        await db('co_managed_project_task_references').insert({ tenant: w.world.customer, reference_id: referenceId, customer_tenant: w.world.sponsor, relationship_id: relationshipId,
          task_id: native.taskA, client_id: w.world.customerClientId, assigned_to: w.world.customerStaff.userId });
        expect(await listRequesterSharedTaskIds(db, sponsorActor, native.projectId)).toEqual([native.taskA]);
        await expect(getRequesterTaskConversation(db, sponsorActor, nativeTarget(native.taskA))).resolves.toMatchObject({ canWrite: true });
        await expect(getRequesterTaskConversation(db, sponsorActor, nativeTarget(native.taskB))).rejects.toThrow();
        await db('co_managed_project_task_references').where({ tenant: w.world.customer, reference_id: referenceId }).update({ active: false });
        await expect(getRequesterTaskConversation(db, sponsorActor, nativeTarget(native.taskA))).rejects.toThrow();
      });

      it('the portal shared-task list for a co_managed customer project names every visible task', async () => {
        const { listRequesterSharedTaskIds } = await requester();
        expect(await listRequesterSharedTaskIds(db, actorOf(portal), w.project.projectId)).toEqual([w.taskId]);
      });
    });

    describe('denials', () => {
      it('a contact of another company', async () => {
        const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
        const otherClient = randomUUID();
        await db('clients').insert({ tenant: w.world.customer, client_id: otherClient, client_name: 'Other Co' });
        const stranger = await addPortalUser(db, w, { clientId: otherClient });
        await expect(getRequesterTaskConversation(db, actorOf(stranger), target())).rejects.toThrow();
        await expect(createRequesterTaskComment(db, actorOf(stranger), target(), { operationId: randomUUID(), text: 'no' })).rejects.toThrow();
      });
      it('a project whose portal config hides tasks', async () => {
        const { getRequesterTaskConversation } = await requester();
        const hidden = await seedL3cProject(db, w.world, 'Hidden tasks', ['Quiet']);
        await db('projects').where({ tenant: w.world.customer, project_id: hidden.projectId }).update({ client_portal_config: JSON.stringify({ show_tasks: false }) });
        await expect(getRequesterTaskConversation(db, actorOf(portal), { projectId: hidden.projectId, taskId: hidden.taskIds[0] })).rejects.toThrow();
      });
      it('a task that is not in the named project', async () => {
        const { getRequesterTaskConversation } = await requester();
        const other = await seedL3cProject(db, w.world, 'Other project', ['Elsewhere']);
        await db('projects').where({ tenant: w.world.customer, project_id: other.projectId }).update({ client_portal_config: JSON.stringify({ show_tasks: true }) });
        await expect(getRequesterTaskConversation(db, actorOf(portal), { projectId: w.project.projectId, taskId: other.taskIds[0] })).rejects.toThrow();
      });
      it('a role without project:read, and a role that cannot comment (read ok, write denied)', async () => {
        const { getRequesterTaskConversation, createRequesterTaskComment } = await requester();
        const none = await addPortalUser(db, w, { permissions: [] });
        await expect(getRequesterTaskConversation(db, actorOf(none), target())).rejects.toThrow();
        const readOnly = await addPortalUser(db, w, { permissions: [['project', 'read']] });
        expect((await getRequesterTaskConversation(db, actorOf(readOnly), target())).canWrite).toBe(false);
        await expect(createRequesterTaskComment(db, actorOf(readOnly), target(), { operationId: randomUUID(), text: 'no' })).rejects.toThrow();
      });
      it('a revoked or unknown session, and an internal (non-client) user', async () => {
        const { getRequesterTaskConversation } = await requester();
        const revoked = await addPortalUser(db, w);
        await db('sessions').where({ tenant: w.world.customer, session_id: revoked.sessionId }).update({ revoked_at: db.fn.now() });
        await expect(getRequesterTaskConversation(db, actorOf(revoked), target())).rejects.toThrow();
        await expect(getRequesterTaskConversation(db, { ...actorOf(portal), sessionId: randomUUID() }, target())).rejects.toThrow();
        await expect(getRequesterTaskConversation(db, w.customerActor, target())).rejects.toThrow();
      });
      it('malformed input never reaches the database', async () => {
        const { createRequesterTaskComment } = await requester();
        await expect(createRequesterTaskComment(db, actorOf(portal), target(), { operationId: 'nope', text: 'x' })).rejects.toThrow();
        await expect(createRequesterTaskComment(db, actorOf(portal), target(), { operationId: randomUUID(), text: 'x', userId: 'u' } as any)).rejects.toThrow();
      });
    });
  });
}
