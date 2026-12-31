import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T006 (document half): with the bundle-rule loader throwing, document reads are denied. The kernel and
// the bundle provider are real; only the database, the rule query and the attachment check are faked.
const state = vi.hoisted(() => ({
  resolveBundleRules: async (..._args: any[]) => [] as any[],
  loadCalls: 0,
  descriptionSessions: [] as any[],
  projectTasks: [] as any[],
  tickets: [] as any[],
  templateImages: [] as any[],
  portalScope: 'client',
  deniedPermission: '',
  rows: {} as Record<string, unknown[]>,
  failingTable: null as string | null,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_trx: unknown, tenant: string) => ({
    tenantJoin: (query: unknown) => query,
    table: (table: string) => {
      let entityTypes: string[] | undefined;
      let excludedCreator: string | undefined;
      let states: string[] = [];
      const rows = () => (table === state.failingTable
        ? Promise.reject(new Error(`${table} lookup failed`))
        : Promise.resolve(table === 'project_task_description_upload_sessions'
          ? state.descriptionSessions.filter(row => row.tenant === tenant && row.created_by !== excludedCreator && (!states.length || states.includes(row.state)))
          : table === 'project_tasks as pt' ? state.projectTasks
          : table === 'tickets' ? state.tickets
          : table === 'project_template_task_images' ? state.templateImages : (state.rows[table] ?? []).filter((row: any) => !entityTypes || entityTypes.includes(row.entity_type))));
      const query: any = {
        where: (filter: any) => { if (filter?.entity_type) entityTypes = [filter.entity_type]; return query; },
        whereNotNull: () => query,
        whereNot: (condition: { created_by?: string }) => { excludedCreator = condition.created_by; return query; },
        whereIn: (column: string, values: string[]) => { if (column === 'state') states = values; if (column === 'entity_type') entityTypes = values; return query; },
        orderBy: () => query,
        modify: () => query,
        select: () => query,
        first: async () => undefined,
        then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) => rows().then(resolve, reject),
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: async (_user: unknown, resource: string) => state.deniedPermission !== '*' && resource !== state.deniedPermission }));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({
  getClientContactVisibilityContext: async (_trx: unknown, _tenant: string, contactId: string) => ({
    clientId: contactId.replace('contact-', ''), contactId, effectiveProjectScope: state.portalScope,
  }),
}));
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: (...args: any[]) => {
    state.loadCalls += 1;
    return state.resolveBundleRules(...args);
  },
}));
vi.mock('../ticketCommentAttachments', () => ({
  canReadCommentAttachment: async () => true,
  isPublicAttachmentComment: async () => false,
}));

import { authorizeAndRedactDocuments, authorizeAndRedactDocumentsForAction } from '../documentAuthorization';

const trx = {} as any;
const user = { user_id: 'u1', user_type: 'internal', roles: [{ role_id: 'r1' }] } as any;
const userWithoutLoadedRoles = { user_id: 'u1', user_type: 'internal', roles: [] } as any;
const documents = [
  { document_id: 'd1', created_by: 'u1', is_client_visible: false },
  { document_id: 'd2', created_by: 'someone-else', is_client_visible: true },
] as any[];

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.resolveBundleRules = async () => [];
  state.loadCalls = 0;
  state.descriptionSessions = [];
  state.projectTasks = [];
  state.tickets = [];
  state.templateImages = [];
  state.portalScope = 'client';
  state.deniedPermission = '';
  state.rows = {};
  state.failingTable = null;
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorLog.mockRestore();
});

describe('document reads when bundle rules cannot be loaded (T006)', () => {
  it.each(['read', 'update'] as const)('applies API-key narrowing to document %s decisions', async action => {
    const subjects: any[] = [];
    state.resolveBundleRules = async (_trx, evaluation) => {
      subjects.push(evaluation.subject);
      return evaluation.subject.apiKeyId === 'restricted-key'
        ? [{ id: 'key-owned-images', resource: 'document', action, templateKey: 'own' }]
        : [];
    };
    await expect(authorizeAndRedactDocumentsForAction(trx, 't1', user, documents, action)).resolves.toEqual(documents);
    await expect(authorizeAndRedactDocumentsForAction(trx, 't1', { ...user, apiKeyId: 'restricted-key' }, documents, action))
      .resolves.toEqual([documents[0]]);
    expect(subjects.some(subject => subject.apiKeyId === 'restricted-key')).toBe(true);
  });

  it('returns the same documents while rules load, so the denial below is the fault and nothing else', async () => {
    await expect(authorizeAndRedactDocuments(trx, 't1', user, documents)).resolves.toEqual(documents);
  });

  it('returns no documents', async () => {
    state.resolveBundleRules = async () => { throw new Error('bundle lookup failed'); };
    await expect(authorizeAndRedactDocuments(trx, 't1', user, documents)).resolves.toEqual([]);
    expect(state.loadCalls).toBe(documents.length);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });
});

describe('document reads when the subject cannot be resolved', () => {
  it.each(['user_roles', 'team_members', 'users'])('returns nothing when the %s lookup fails', async (table) => {
    state.failingTable = table;
    await expect(authorizeAndRedactDocuments(trx, 't1', userWithoutLoadedRoles, documents)).rejects.toThrow(`${table} lookup failed`);
    expect(state.loadCalls).toBe(0);
  });
});

describe('verified mailbox access to ticket attachments', () => {
  // Email preparation and verified downloads use a contact/client ID, not an account.
  const recipient = { user_id: 'contact-1', user_type: 'client', clientId: 'client-1', roles: [] } as any;
  const images = documents.map(document => ({ ...document, is_client_visible: true }));
  const associations = new Map(images.map(document => [document.document_id, [
    { document_id: document.document_id, entity_type: 'ticket', entity_id: 'ticket-1' },
  ]]));
  const grant = async (id: string) => id === images[0].document_id;

  beforeEach(() => {
    state.deniedPermission = '*';
    state.tickets = [{ ticket_id: 'ticket-1', client_id: 'client-1' }];
  });

  it('honors only the document-scoped grant for an accountless recipient', async () => {
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, undefined, associations)).resolves.toEqual([]);
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, grant, associations)).resolves.toEqual([images[0]]);
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, async () => false, associations)).resolves.toEqual([]);
  });

  it.each(['update', 'delete'] as const)('does not grant %s access', async action => {
    await expect(authorizeAndRedactDocumentsForAction(trx, 't1', recipient, images, action, grant, associations)).resolves.toEqual([]);
  });

  it('still enforces document visibility, client scope and narrowing rules', async () => {
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient,
      [{ ...images[0], is_client_visible: false }], grant, associations)).resolves.toEqual([]);
    await expect(authorizeAndRedactDocuments(trx, 't1', { ...recipient, clientId: 'other-client' },
      images, grant, associations)).resolves.toEqual([]);
    state.resolveBundleRules = async () => [{ resource: 'document', action: 'read', templateKey: 'own' }];
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, grant, associations)).resolves.toEqual([]);
  });

  it('does not expose another uploader\'s pending images', async () => {
    state.descriptionSessions = [{ tenant: 't1', created_by: 'u1', state: 'open', document_ids: ['d1'] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, grant, associations)).resolves.toEqual([]);
  });

  it.each(['project_task', 'template', 'asset'])('keeps %s destination authorization even with a mailbox grant', async destination => {
    const links = new Map([...associations].map(([id, rows]) => [id, [...rows]]));
    if (destination === 'template') {
      state.templateImages = [{ document_id: 'd1' }];
    } else {
      links.get('d1')!.push({ document_id: 'd1', entity_type: destination, entity_id: 'destination-1' });
    }
    state.projectTasks = [{ task_id: 'destination-1', project_id: 'project-1', client_id: 'client-1' }];
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, images, grant, links)).resolves.toEqual([]);
  });

  it('does not restore the source mailbox grant after promotion removes its ticket association', async () => {
    const links = new Map([['d1', [{ document_id: 'd1', entity_type: 'project_task', entity_id: 'task-1' }]]]);
    state.projectTasks = [{ task_id: 'task-1', project_id: 'project-1', client_id: 'client-1' }];
    await expect(authorizeAndRedactDocuments(trx, 't1', recipient, [images[0]], grant, links)).resolves.toEqual([]);
  });
});

describe('pending task-description document ownership', () => {
  it('refuses reuse of discarded images by their owner while allowing authorized cleanup', async () => {
    state.descriptionSessions = [{ tenant: 't1', created_by: 'u1', state: 'discarded', document_ids: ['d1'] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', user, [documents[0]])).resolves.toEqual([]);
    await expect(authorizeAndRedactDocumentsForAction(trx, 't1', user, [documents[0]], 'update')).resolves.toEqual([]);
    await expect(authorizeAndRedactDocumentsForAction(trx, 't1', user, [documents[0]], 'delete')).resolves.toEqual([documents[0]]);
  });
  it.each(['open', 'saved', 'discarded'])("hides another uploader's pending images in a %s session", async sessionState => {
    state.descriptionSessions = [{ tenant: 't1', created_by: 'someone-else', state: sessionState, document_ids: ['d2'] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', user, documents)).resolves.toEqual([documents[0]]);
  });

  it('allows committed images after they leave session ownership', async () => {
    state.descriptionSessions = [{ tenant: 't1', created_by: 'someone-else', state: 'saved', document_ids: [] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', user, documents)).resolves.toEqual(documents);
  });

  it.each([
    { tenant: 't1', created_by: 'u1', state: 'open' },
    { tenant: 'other-tenant', created_by: 'someone-else', state: 'open' },
  ])('keeps ordinary authorization for owned, committed and foreign-tenant sessions: %o', async session => {
    state.descriptionSessions = [{ ...session, document_ids: ['d2'] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', user, documents)).resolves.toEqual(documents);
  });
});


describe('client access to committed task-description images', () => {
  const clientUser = { ...user, user_id: 'client-user', user_type: 'client', clientId: 'client-1', contact_id: 'contact-client-1' };
  const image: any = { document_id: 'image-1', created_by: 'uploader', is_client_visible: true };
  const associations = new Map([['image-1', [{ document_id: 'image-1', entity_type: 'project_task', entity_id: 'task-1' }]]]);
  const task = { task_id: 'task-1', project_id: 'project-1', client_id: 'client-1', contact_name_id: 'contact-client-1',
    is_inactive: false, is_visible: true, description: '![Screenshot](/api/documents/view/image-1)',
    client_portal_config: { show_tasks: true, visible_task_fields: ['description'] } };

  it('allows committed images in the client scope, but denies private images and other clients', async () => {
    state.projectTasks = [structuredClone(task)];
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, associations)).resolves.toEqual([image]);
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [{ ...image, is_client_visible: false }], undefined, associations)).resolves.toEqual([]);
    await expect(authorizeAndRedactDocuments(trx, 't1', { ...clientUser, clientId: 'another-client' }, [image], undefined, associations)).resolves.toEqual([]);
  });

  it('allows the destination client only after the copied task is associated', async () => {
    state.projectTasks = [task, { ...task, task_id: 'task-2', client_id: 'client-2' }];
    const destinationUser = { ...clientUser, clientId: 'client-2', contact_id: 'contact-client-2' };
    await expect(authorizeAndRedactDocuments(trx, 't1', destinationUser, [image], undefined, associations)).resolves.toEqual([]);
    const copied = new Map([['image-1', [...associations.get('image-1')!, { document_id: 'image-1', entity_type: 'project_task', entity_id: 'task-2' }]]]);
    await expect(authorizeAndRedactDocuments(trx, 't1', destinationUser, [image], undefined, copied)).resolves.toEqual([image]);
    await expect(authorizeAndRedactDocuments(trx, 't1', { ...clientUser, clientId: 'client-3' }, [image], undefined, copied)).resolves.toEqual([]);
  });

  it('keeps session-owned drafts inaccessible even if marked client-visible', async () => {
    state.projectTasks = [task];
    state.descriptionSessions = [{ tenant: 't1', created_by: 'uploader', state: 'open', document_ids: ['image-1'] }];
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, associations)).resolves.toEqual([]);
  });

  it('requires contact-scoped access to the parent even with another client association', async () => {
    state.portalScope = 'contact';
    state.projectTasks = [{ ...task, contact_name_id: 'excluded-contact' }];
    const linkedToClient = new Map([['image-1', [...associations.get('image-1')!,
      { document_id: 'image-1', entity_type: 'client', entity_id: 'client-1' }]]]);
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, linkedToClient)).resolves.toEqual([]);
    state.projectTasks = [task];
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, linkedToClient)).resolves.toEqual([image]);
  });

  it.each([
    { is_inactive: true }, { is_visible: false },
    { client_portal_config: { show_tasks: false, visible_task_fields: ['description'] } },
    { client_portal_config: { show_tasks: true, visible_task_fields: ['task_name'] } },
  ])('denies hidden parent content: %o', async overrides => {
    state.projectTasks = [{ ...task, ...overrides }];
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, associations)).resolves.toEqual([]);
  });

  it('requires project read permission and a surviving parent task', async () => {
    state.projectTasks = [task]; state.deniedPermission = 'project';
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, associations)).resolves.toEqual([]);
    state.deniedPermission = ''; state.projectTasks = [];
    await expect(authorizeAndRedactDocuments(trx, 't1', clientUser, [image], undefined, associations)).resolves.toEqual([]);
  });

  it('applies the parent project decision for internal readers as well', async () => {
    state.projectTasks = [task];
    await expect(authorizeAndRedactDocuments(trx, 't1', user, [image], undefined, associations)).resolves.toEqual([image]);
    state.resolveBundleRules = async () => { throw new Error('parent rules unavailable'); };
    await expect(authorizeAndRedactDocuments(trx, 't1', user, [image], undefined, associations)).resolves.toEqual([]);
  });

  it.each(['description', 'description_rich_text', 'project_tasks.description', 'values.description', '*'])(
    'denies inline image bytes when the parent field %s is redacted', async field => {
      state.projectTasks = [task];
      state.resolveBundleRules = async () => [{ resource: 'project', action: 'read', redactedFields: [field], constraintKey: 'hide_sensitive_fields' }];
      await expect(authorizeAndRedactDocuments(trx, 't1', user, [image], undefined, associations)).resolves.toEqual([]);
    },
  );
});

it('keeps a Zoom transcript in its original scope when a linked contact moves', async () => {
  state.rows = {
    contacts: [{ contact_name_id: 'contact', client_id: 'new' }],
    'telephony_call_artifacts as a': [{ document_id: 'd1', matched_client_id: 'original' }],
    document_associations: documents.flatMap(({ document_id }) => [
      { document_id, entity_type: 'client', entity_id: 'original' },
      { document_id, entity_type: 'contact', entity_id: 'contact' },
    ]),
  };
  const read = (client: string) => {
    state.resolveBundleRules = async () => [
      { id: 'scope', resource: 'document', action: 'read', templateKey: 'selected_clients', selectedClientIds: [client] },
    ];
    return authorizeAndRedactDocuments(trx, 't1', user, documents);
  };
  expect(await read('new')).toEqual([documents[1]]);
  expect(await read('original')).toEqual(documents);
});
