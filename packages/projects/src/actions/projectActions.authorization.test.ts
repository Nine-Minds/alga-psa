// @vitest-environment node

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { user_id: 'u1', user_type: 'internal', roles: [] },
  tenant: 't1',
  projectRows: [] as any[],
  clientRows: [] as any[],
  quickViewClient: null as any,
  projectBundleRules: null as import('@alga-psa/authorization/kernel').BundleNarrowingRule[] | null,
  projectDecisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  clientDecisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  clientScopePermitted: true,
  usePickerQuery: false,
  pickerScopeIds: null as string[] | null,
  permission: vi.fn(async (..._args: any[]) => true),
  projectRead: vi.fn(),
  updateProject: vi.fn(),
  contactDecision: vi.fn(),
  contactScope: true,
  clientUpdates: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  getByIds: vi.fn(),
  getById: vi.fn(),
  getQuickViewClient: vi.fn(),
  updateQuickViewClient: vi.fn(),
  locationRows: [] as any[],
  contactRows: [] as any[],
  locationContactRows: [] as any[],
  equipment: vi.fn(),
  assetDecisions: vi.fn(),
  updateQuickViewLocation: vi.fn(),
  createQuickViewLocation: vi.fn(),
  getPhases: vi.fn(async () => [{ phase_id: 'phase1', project_id: 'p1', phase_name: 'Phase', wbs_code: '1' }]),
  phase: { phase_id: 'phase1', project_id: 'p1', phase_name: 'Phase', description: 'Secret', status: 'active' } as any,
  getMaskedByIds: vi.fn(),
  queryTable: vi.fn(),
  pickerWhereIn: vi.fn(),
  logoUrls: vi.fn(async (..._args: any[]) => new Map()),
}));

function queryFor(rows: any[], projectSelection = false) {
  let contactIds: string[] | undefined;
  let activeContactsOnly = false;
  let locationIds: string[] | undefined;
  let clientIds: string[] | undefined;
  const filters: Record<string, unknown> = {};
  let selected: string[] = [];
  const matchingRows = () => rows.filter(row =>
    Object.entries(filters).every(([field, value]) => !Object.hasOwn(row, field) || row[field] === value)
      && (!locationIds || locationIds.includes(row.location_id))
      && (!clientIds || clientIds.includes(row.client_id))
      && (!contactIds || contactIds.includes(row.contact_name_id))
      && (!activeContactsOnly || !row.is_inactive));
  const query: any = {
    select: (...fields: string[]) => { if (projectSelection && !Array.isArray(fields[0])) selected = fields; return query; },
    orderBy: () => query,
    whereIn: (field: string, ids: string[]) => {
      if (field === 'contacts.contact_name_id') contactIds = contactIds ? contactIds.filter(id => ids.includes(id)) : ids;
      if (field === 'cl.location_id') locationIds = ids;
      if (field === 'c.client_id') clientIds = clientIds ? clientIds.filter(id => ids.includes(id)) : ids;
      return query;
    },
    whereNotNull: () => query,
    where: (field: string | object, value: unknown) => {
      if (typeof field === 'object') Object.assign(filters, field);
      else if (field === 'contacts.client_id') filters.client_id = value;
      return query;
    },
    whereRaw: (sql: string) => { if (sql.includes('contacts.is_inactive')) activeContactsOnly = true; return query; },
    first: async () => matchingRows()[0],
    then: (resolve: (value: any[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(
      projectSelection && selected.length ? matchingRows().map((row) => Object.fromEntries(selected.map((field) => [field.replace(/^contacts\./, ''), row[field.replace(/^contacts\./, '')]]))) : matchingRows()
    ).then(resolve, reject),
  };
  return query;
}

// Execute the shared picker query against a tenant-scoped fixture, including the tag subquery.
function pickerQuery(rows: any[], predicates: Array<(row: any) => boolean> = [], ordered = false) {
  let selected: string[] = [];
  const query = {
    select: (...fields: string[]) => {
      selected = fields.map((field) => field.split('.').at(-1)!);
      return query;
    },
    then: (resolve: (result: any[]) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(query.matchingRows().map((row) => Object.fromEntries(selected.map((name) => [name, row[name]]))))
        .then(resolve, reject),
    clone: () => pickerQuery(rows, [...predicates], ordered),
    matchingRows: () => {
      const matches = rows.filter((row) => predicates.every((predicate) => predicate(row)));
      return ordered ? matches.sort((a, b) => a.client_name.localeCompare(b.client_name)) : matches;
    },
    orderByRaw: () => { ordered = true; return query; },
    orderBy: () => query,
    where: (field: string, value: unknown) => {
      predicates.push((row) => row[field.split('.').at(-1)!] === value);
      return query;
    },
    whereRaw: (_sql: string, [pattern]: [string]) => {
      const term = pattern.slice(1, -1).toLowerCase();
      predicates.push((row) => row.client_name.toLowerCase().includes(term));
      return query;
    },
    whereIn: (field: string, values: string[] | { matchingIds: () => string[] }) => {
      state.pickerWhereIn(field, values);
      const ids = new Set(Array.isArray(values) ? values : values.matchingIds());
      predicates.push((row) => ids.has(row[field.split('.').at(-1)!]));
      return query;
    },
  };
  return query;
}

vi.mock('../models/project', () => ({ default: {
  getByIds: (...args: any[]) => state.getByIds(...args),
  getMaskedByIds: (...args: any[]) => state.getMaskedByIds(...args),
  getById: (...args: any[]) => state.getById(...args),
  getAllRecords: async () => state.projectRows,
  getByIdRecord: async (_trx: unknown, _tenant: string, id: string) => state.projectRows.find(p => p.project_id === id) ?? state.getById(),
  enrichDisplayData: async (_trx: unknown, _tenant: string, projects: unknown[]) => projects,
  update: (...args: unknown[]) => state.updateProject(...args),
  getCustomStatus: async () => undefined,
  getPhases: () => state.getPhases(),
  getPhaseById: async () => state.phase,
  getProjectStatusMappings: async () => [{ project_status_mapping_id: 's1' }],
  getEffectiveStatusMappings: async () => [],
} }));
vi.mock('../models/projectTask', () => ({ default: {
  getTasks: async () => [], getAllTaskChecklistItems: async () => ({}),
  getAllTaskTicketLinks: async () => ({}), getAllTaskResources: async () => ({}),
} }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsersBasic: vi.fn(async () => []), findUserById: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ getContactByContactNameId: vi.fn() }));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getClientById: (...args: any[]) => state.getQuickViewClient(...args) }));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({ updateClient: (...args: any[]) => state.updateQuickViewClient(...args) }));
vi.mock('@alga-psa/auth', () => {
  const wrap = (handler: Function) => (...args: any[]) => handler(state.user, { tenant: state.tenant }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => state.permission(...args) }));
vi.mock('@alga-psa/validation', () => ({ validateArray: vi.fn(), validateData: vi.fn() }));
vi.mock('@alga-psa/clients/actions/clientLocationActions', () => ({
  createClientLocation: (...args: any[]) => state.createQuickViewLocation(...args),
  updateClientLocation: (...args: any[]) => state.updateQuickViewLocation(...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (name: string) => {
      state.queryTable(name);
      if (name === 'projects') return queryFor(state.projectRows);
      if (name === 'project_phases') return queryFor([state.phase]);
      if (name === 'contacts') return queryFor(state.contactRows, true);
      if (name === 'contact_locations as cl') return queryFor(state.locationContactRows);
      if (state.usePickerQuery && name === 'clients as c') {
        return pickerQuery(state.clientRows.filter((row) => row.tenant === state.tenant));
      }
      if (name === 'tag_mappings as tm') {
        let tags: string[] = [];
        const mapping = {
          select: () => mapping,
          where: () => mapping,
          whereIn: (_field: string, values: string[]) => { tags = values; return mapping; },
          matchingIds: () => state.clientRows.filter((row) => row.tenant === state.tenant
            && row.tags?.some((tag: string) => tags.includes(tag))).map((row) => row.client_id),
        };
        return mapping;
      }
      if (name.includes('clients')) return queryFor(state.clientRows);
      if (name === 'client_locations') return queryFor(state.locationRows);
      return queryFor([]);
    },
  }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => unknown) => callback({ raw: () => ({}) }),
  registerAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/tags/lib/displayTags', () => ({ attachDisplayTags: async (_db: unknown, _tenant: string, _user: unknown, _type: string, rows: unknown[]) => rows }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: (...args: any[]) => state.logoUrls(...args) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('../schemas/project.schemas', () => ({ createProjectSchema: {}, updateProjectSchema: { shape: { description: {}, budgeted_hours: {}, status: {} }, parse: (patch: unknown) => patch }, projectPhaseSchema: {} }));
vi.mock('../lib/orderingUtils', () => ({ OrderingService: class {} }));
vi.mock('../services/projectOrderingService', () => ({ regeneratePhaseOrderKeys: vi.fn() }));
vi.mock('../lib/kanbanPreferences', () => ({ projectKanbanHiddenStatusesKey: vi.fn() }));
vi.mock('@shared/services/numberingService', () => ({ SharedNumberingService: class {} }));
vi.mock('@alga-psa/workflow-streams', () => ({
  buildProjectBillingSchedulePayload: vi.fn(), buildProjectMilestoneReadyPayload: vi.fn(), buildProjectCreatedPayload: vi.fn(),
  buildProjectStatusChangedPayload: vi.fn(), buildProjectUpdatedPayload: vi.fn(), buildProjectAssignedPayload: vi.fn(), buildProjectClosedPayload: vi.fn(),
}));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn(), deleteEntitiesTags: vi.fn() }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string) => ({ actionError: message }),
  isActionMessageError: (error: any) => typeof error?.actionError === 'string',
  isActionPermissionError: () => false,
  permissionError: (message: string) => ({ permissionError: message }),
}));
vi.mock('@alga-psa/tags/actions/tagActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tags/actions/tagActions')>()),
  findTagsByEntityIds: async () => [],
}));
vi.mock('./projectTaskActions', () => ({ filterAuthorizedTicketIds: vi.fn(async () => []) }));
vi.mock('../lib/taskTicketMapping', () => ({ applyTicketLinkRestriction: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
// The bundle-backed cases stub policy storage and subject loading, keeping the
// production project decider, bundle provider, mutation gate and projector in the save path.
vi.mock('../../../authorization/src/subject/index', () => ({
  resolveAuthorizationSubject: async () => ({ tenant: state.tenant, userId: state.user.user_id, userType: 'internal' }),
}));
vi.mock('../../../authorization/src/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: async () => state.projectBundleRules ?? [],
}));
vi.mock('../lib/projectReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/projectReadAuthorization')>();
  return {
    ...actual,
    assertProjectActionAllowed: async (...args: Parameters<typeof actual.assertProjectActionAllowed>) => {
      if (state.projectBundleRules) return actual.assertProjectActionAllowed(...args);
      const project = await state.getById(...args.slice(0, 3));
      if (!project) throw new Error('Project not found');
      const decision = state.projectDecisions.get(args[3]) ?? { allowed: false, redactedFields: [], governed: false };
      if (!decision.allowed) throw new Error('Permission denied: Cannot read project');
      return { project, ...decision, governed: false };
    },
    assertProjectRecordActionAllowed: async (...args: Parameters<typeof actual.assertProjectRecordActionAllowed>) => {
      if (state.projectBundleRules) return actual.assertProjectRecordActionAllowed(...args);
      const decision = state.projectDecisions.get(args[3].project_id ?? '') ?? { allowed: false, redactedFields: [], governed: false };
      if (!decision.allowed) throw new Error(`Permission denied: Cannot ${args[4]} project`);
      return { ...decision, governed: false };
    },
    assertProjectMutationAllowed: async (...args: Parameters<typeof actual.assertProjectMutationAllowed>) => {
      if (state.projectBundleRules) return actual.assertProjectMutationAllowed(...args);
      if (!state.projectDecisions.get(args[3])?.allowed) throw new Error('Permission denied: Cannot read project');
      return state.getById();
    },
    createProjectActionDecider: async (...args: Parameters<typeof actual.createProjectActionDecider>) =>
      state.projectBundleRules ? actual.createProjectActionDecider(...args) : async (project: { project_id?: string | null }) =>
        state.projectDecisions.get(project.project_id ?? '') ?? { allowed: false, redactedFields: [], governed: false },
    createProjectReadAuthorizer: async (...args: Parameters<typeof actual.createProjectReadAuthorizer>) =>
      state.projectBundleRules ? actual.createProjectReadAuthorizer(...args)
        : async (project: any) => state.projectDecisions.get(project.project_id) ?? { allowed: false, redactedFields: [], governed: false },
    // Keep the production read projection while using this suite's preloaded decisions.
    readProjectRecord: async (_trx: unknown, _tenant: string, _user: unknown, id: string) => {
      const { projectReadProjection } = await import('../lib/projectListProjection');
      const row = state.projectRows.find(p => p.project_id === id) ?? await state.getById();
      if (!row) throw new Error('Project not found');
      const decision = state.projectDecisions.get(id);
      const project = decision?.allowed && projectReadProjection(row, decision.redactedFields);
      if (!project) throw new Error('Permission denied: Cannot read project');
      return { project, decision };
    },
    createProjectReadDecider: async (...args: Parameters<typeof actual.createProjectReadDecider>) =>
      state.projectBundleRules ? actual.createProjectReadDecider(...args) : async (project: { project_id?: string | null }) =>
        state.projectDecisions.get(project.project_id ?? '') ?? { allowed: false, redactedFields: [], governed: false },
    createClientReadDecider: async () => async (client: any) => state.clientDecisions.get(client.client_id) ?? { allowed: false, redactedFields: [] },
  };
});
vi.mock('@alga-psa/authorization/assetReadAuthorization', async (importOriginal) => ({
  ...await importOriginal(),
  createAssetReadContext: vi.fn(async () => ({})),
  authorizeReadableAssets: (...args: unknown[]) => state.assetDecisions(...args),
}));
vi.mock('../../../assets/src/components/shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({ statuses: [] }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; name?: string }) =>
      (options?.defaultValue ?? key).replace('{{name}}', options?.name ?? ''),
  }),
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('@alga-psa/shared/models/holderEquipmentModel', () => ({
  loadHolderEquipment: (...args: unknown[]) => state.equipment(...args),
}));
vi.mock('@alga-psa/authorization/clientReadAuthorization', () => ({
  createContactReadDecider: async () => state.contactDecision,
  createClientAccessDecider: async (_trx: unknown, _tenant: string, _user: unknown, action: string) => async (client: any) =>
    (action === 'update' ? state.clientUpdates.get(client.client_id)
      ?? { allowed: state.clientDecisions.get(client.client_id)?.allowed ?? false, redactedFields: [] }
      : state.clientDecisions.get(client.client_id)) ?? { allowed: false, redactedFields: [] },
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async (resource: string) => ({
      narrowed: resource === 'client' && state.pickerScopeIds !== null,
      apply: (query: any) => {
        if (resource === 'contact' && !state.contactScope) query.whereIn('contacts.contact_name_id', []);
        if (resource === 'client' && state.pickerScopeIds) query.whereIn('c.client_id', state.pickerScopeIds);
        return query;
      },
    }),
    permits: async () => state.clientScopePermitted,
  }),
}));
vi.mock('@alga-psa/inventory/lib/staging', () => ({ countActiveStockClaims: vi.fn() }));

import { getAllClientsForProjects, isSavedProjectViewClientObsolete, searchProjectClientsForPicker, getProjectEditAccess, getProjectClientQuickView, getProjectClientQuickViewContacts, getProjectClientLocationsQuickView, getProjectClientLocationContactsQuickView, getProjectClientLocationEquipment, updateProjectClientLocationQuickView, mutateProjectClientLocationQuickView, updateProjectClientQuickView, getProjects, getProject, getProjectMetadata, getProjectDetails, getProjectsWithPhases, getProjectTreeData, getProjectPhase, loadProjectListItemsByIds, updateProject } from './projectActions';
import { coManagedProjectFamilyMask, coManagedHiddenColumns, CO_MANAGED_PROJECT_COLUMNS } from '@alga-psa/co-managed/projectFieldMask';

function largeClientDirectory() {
  return Array.from({ length: 205 }, (_, index) => ({
    client_id: `c-${index}`, client_name: `Branch ${String(index).padStart(3, '0')}`,
    tenant: 't1', client_type: 'company', is_inactive: false,
  }));
}

describe('project action authorization boundaries', () => {
  beforeEach(() => {
    state.projectRows = [];
    state.clientRows = [];
    state.projectDecisions.clear();
    state.projectBundleRules = null;
    state.updateProject.mockReset();
    state.contactScope = true;
    state.contactDecision.mockReset().mockResolvedValue({ allowed: true, redactedFields: [] });
    state.clientDecisions.clear();
    state.clientUpdates.clear();
    state.usePickerQuery = false;
    state.clientScopePermitted = true;
    state.pickerScopeIds = null;
    state.permission.mockReset().mockResolvedValue(true);
    state.getByIds.mockReset();
    state.getById.mockReset();
    state.getQuickViewClient.mockReset();
    state.updateQuickViewClient.mockReset();
    state.locationRows = [];
    state.contactRows = [];
    state.locationContactRows = [];
    state.equipment.mockReset();
    state.assetDecisions.mockReset();
    state.updateQuickViewLocation.mockReset();
    state.createQuickViewLocation.mockReset();
    state.phase = { phase_id: 'phase1', project_id: 'p1', phase_name: 'Phase', description: 'Secret', status: 'active' };
    state.getPhases.mockClear();
    state.getMaskedByIds.mockReset();
    state.queryTable.mockReset();
    state.pickerWhereIn.mockClear();
    state.logoUrls.mockReset().mockResolvedValue(new Map());
    state.user = { user_id: 'u1', user_type: 'internal', roles: [] };
  });

  it('getProjects honors coarse permission denial at the exported action boundary', async () => {
    state.permission.mockResolvedValue(false);
    await expect(getProjects()).resolves.toEqual({ permissionError: 'Permission denied: Cannot read project' });
    expect(state.queryTable).not.toHaveBeenCalled();
    expect(state.getByIds).not.toHaveBeenCalled();
  });

  it('getProjectPhase applies field and identity redactions from project read decisions', async () => {
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: null }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['description', 'phase_name'] });
    state.phase = { phase_id: 'phase1', project_id: 'p1', phase_name: 'Confidential phase', description: 'Confidential description', status: 'active' };

    const masked = await getProjectPhase('phase1');
    expect(masked).toMatchObject({ phase_id: 'phase1' });
    expect(masked).not.toHaveProperty('phase_name');
    expect(masked).not.toHaveProperty('description');

    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['phase_id'] });
    await expect(getProjectPhase('phase1')).resolves.toBeNull();

    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['project'] });
    await expect(getProjectPhase('phase1')).rejects.toThrow('Permission denied: Cannot read project');

    state.projectDecisions.set('p1', { allowed: false, redactedFields: [] });
    await expect(getProjectPhase('phase1')).rejects.toThrow('Permission denied: Cannot read project');

    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    await expect(getProjectPhase('phase1')).resolves.toEqual(state.phase);
  });

  it('getProjects omits record-denied rows and returns masked fields for authorized rows', async () => {
    state.projectRows = [
      { project_id: 'p1', assigned_to: null, client_id: 'c1' },
      { project_id: 'p2', assigned_to: null, client_id: 'c2' },
    ];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['description'] });
    state.projectDecisions.set('p2', { allowed: false, redactedFields: [] });
    state.getMaskedByIds.mockImplementation(async (_trx, _tenant, ids: string[], fields: string[]) => ids.map((project_id) => ({
      project_id, project_name: 'Allowed', description: fields.includes('description') ? null : 'secret', budgeted_hours: 8,
    })));

    await expect(getProjects()).resolves.toEqual([{ project_id: 'p1', project_name: 'Allowed', budgeted_hours: 8 }]);
    expect(state.getByIds).not.toHaveBeenCalled();
    expect(state.getMaskedByIds).toHaveBeenCalledWith(expect.anything(), 't1', ['p1'], ['description']);
  });

  it.each([
    ['initial project list', () => getProjects()],
    ['by-ID project refresh', () => loadProjectListItemsByIds(['p1', 'p2', 'p3'])],
  ] as const)('serializes only authorized rows and permitted values for the %s', async (path, load) => {
    const restricted = {
      project_id: 'p1', project_name: 'Visible project', client_id: 'RESTRICTED-CLIENT-ID',
      client_name: 'RESTRICTED-CLIENT-NAME', clientName: 'RESTRICTED-CLIENT-ALIAS',
      description: 'RESTRICTED-DESCRIPTION', budgeted_hours: 43127,
    };
    const excluded = { project_id: 'p2', project_name: 'EXCLUDED-PROJECT', client_id: 'c2' };
    const unrestricted = {
      project_id: 'p3', project_name: 'Open project', client_id: 'c3',
      client_name: 'Open client', description: 'Open description', budgeted_hours: 12,
    };
    state.projectRows = [restricted, excluded, unrestricted];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [
      'fields.description', 'fields.budgeted_hours', 'clients.client_name',
    ] });
    state.projectDecisions.set('p2', { allowed: false, redactedFields: [] });
    state.projectDecisions.set('p3', { allowed: true, redactedFields: [] });
    // Return raw fixture rows to exercise the action's projection independently of the SQL mask.
    const loadRows = async (_trx: unknown, _tenant: string, ids: string[]) =>
      state.projectRows.filter(({ project_id }) => ids.includes(project_id));
    state.getMaskedByIds.mockImplementation(loadRows);
    state.getByIds.mockImplementation(loadRows);

    const serialized = JSON.stringify(await load());
    const expectedRows = [{
      project_id: 'p1', project_name: 'Visible project',
    }, unrestricted];
    expect(JSON.parse(serialized)).toEqual(path === 'initial project list'
      ? expectedRows
      : { projects: expectedRows, metadata: { projectTags: {} } });
    expect(serialized).not.toMatch(/RESTRICTED-|EXCLUDED-PROJECT|43127/);
    expect(state.getMaskedByIds).toHaveBeenCalledWith(expect.anything(), 't1', ['p1'], [
      'clients.client_name', 'fields.budgeted_hours', 'fields.description',
    ]);
    expect(state.getByIds).toHaveBeenCalledWith(expect.anything(), 't1', ['p3']);
  });

  it('pages and filters a directory of more than 200 authorized clients before fetching page logos', async () => {
    state.usePickerQuery = true;
    const visible = largeClientDirectory().map((client, index) => ({
      ...client, tags: index % 10 === 0 ? ['Priority'] : [],
      default_currency_code: 'USD', lifecycle_status: 'active',
    }));
    const extra = ['denied', 'hidden', 'out-of-scope', 'other-tenant'].map((client_id) => ({
      ...visible[0], client_id, tenant: client_id === 'other-tenant' ? 't2' : 't1',
      client_name: `Branch 000 ${client_id}`,
    }));
    state.clientRows = [...visible, ...extra];
    state.pickerScopeIds = state.clientRows.filter(({ client_id }) => client_id !== 'out-of-scope').map(({ client_id }) => client_id);
    for (const row of state.clientRows) state.clientDecisions.set(row.client_id, { allowed: true, redactedFields: [] });
    state.clientDecisions.set('denied', { allowed: false, redactedFields: [] });
    state.clientDecisions.set('hidden', { allowed: true, redactedFields: ['client_name'] });
    state.clientDecisions.set('c-0', { allowed: true, redactedFields: ['logoUrl', 'client_type'] });
    state.logoUrls.mockResolvedValue(new Map([['c-0', '/secret.png'], ['c-1', '/branch.png']]));

    const first = await searchProjectClientsForPicker({ pageSize: 25 });
    expect(first.total).toBe(205);
    expect(first.clients.map(({ client_id }) => client_id)).toEqual(visible.slice(0, 25).map(({ client_id }) => client_id));
    expect(first.clients[0]).toEqual({
      client_id: 'c-0', client_name: 'Branch 000', client_type: null, is_inactive: false, logoUrl: null,
    });
    expect(first.clients[1].logoUrl).toBe('/branch.png');
    expect(state.logoUrls).toHaveBeenCalledExactlyOnceWith(visible.slice(1, 25).map(({ client_id }) => client_id), 't1');

    const last = await searchProjectClientsForPicker({ page: 8, pageSize: 25 });
    expect(last.total).toBe(205);
    expect(last.clients.map(({ client_id }) => client_id)).toEqual(['c-200', 'c-201', 'c-202', 'c-203', 'c-204']);

    const filtered = await searchProjectClientsForPicker({ search: 'Branch 1', tags: ['Priority'], page: 1, pageSize: 3 });
    expect(filtered.total).toBe(10);
    expect(filtered.clients.map(({ client_id }) => client_id)).toEqual(['c-130', 'c-140', 'c-150']);

    const saved = await searchProjectClientsForPicker({ ids: ['c-204', ...extra.map(({ client_id }) => client_id)],
      search: 'ignored', tags: ['ignored'], page: 12 });
    expect(saved.total).toBe(1);
    expect(saved.clients.map(({ client_id }) => client_id)).toEqual(['c-204']);
    for (const { client_id } of extra) expect(state.logoUrls.mock.calls.flatMap(([ids]) => ids)).not.toContain(client_id);
  });

  it('looks up only the projected client on detail loads and the metadata refresh after a single save', async () => {
    state.usePickerQuery = true;
    state.clientRows = largeClientDirectory();
    for (const row of state.clientRows) state.clientDecisions.set(row.client_id, { allowed: true, redactedFields: [] });
    const linked = state.clientRows[204];
    const { tenant: _tenant, ...option } = linked;
    const project = { project_id: 'p1', client_id: linked.client_id, client_name: linked.client_name, status: 'open' };
    state.projectRows = [project];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    state.getById.mockResolvedValue(project);
    state.getByIds.mockResolvedValue([project]);
    state.getMaskedByIds.mockResolvedValue([project]);
    state.updateProject.mockImplementation(async (_trx, _tenant, _id, patch) => Object.assign(project, patch));

    const loadWithBoundClientLookup = async (load: typeof getProjectMetadata | typeof getProjectDetails) => {
      state.queryTable.mockClear();
      state.pickerWhereIn.mockClear();
      const result = await load('p1');
      expect(state.queryTable.mock.calls.filter(([table]) => table === 'clients as c')).toHaveLength(1);
      expect(state.pickerWhereIn).toHaveBeenCalledExactlyOnceWith('c.client_id', [linked.client_id]);
      return result;
    };
    for (const load of [getProjectMetadata, getProjectDetails]) {
      expect(await loadWithBoundClientLookup(load)).toMatchObject({ clients: [option] });
    }

    await expect(updateProject('p1', { status: 'in-progress' })).resolves.toMatchObject({ status: 'in-progress' });
    expect(state.updateProject).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't1', 'p1', { status: 'in-progress' });
    expect(await loadWithBoundClientLookup(getProjectMetadata)).toMatchObject({
      project: { status: 'in-progress' }, clients: [option],
    });

    state.clientDecisions.set(linked.client_id, { allowed: false, redactedFields: [] });
    for (const load of [getProjectMetadata, getProjectDetails]) {
      expect(await loadWithBoundClientLookup(load)).toMatchObject({ clients: [] });
    }
  });

  it.each(['client_name', 'client_id', null])('skips client lookup when the projected relationship is hidden or absent (%s)', async (field) => {
    state.usePickerQuery = true;
    state.clientRows = largeClientDirectory();
    const linked = state.clientRows[204];
    state.clientDecisions.set(linked.client_id, { allowed: true, redactedFields: [] });
    const project = { project_id: 'p1', client_id: field ? linked.client_id : null, client_name: field ? linked.client_name : null };
    state.projectRows = [project];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: field ? [field] : [] });
    state.getById.mockResolvedValue(project);
    state.getByIds.mockResolvedValue([project]);
    state.getMaskedByIds.mockResolvedValue([project]);
    for (const load of [getProjectMetadata, getProjectDetails]) {
      await expect(load('p1')).resolves.toMatchObject({ project: { project_id: 'p1' }, clients: [] });
    }
    expect(state.queryTable).not.toHaveBeenCalledWith('clients as c');
  });

  it('getAllClientsForProjects denies coarse permission and record access at the exported boundary', async () => {
    state.clientRows = [{ client_id: 'c1', client_name: 'Acme', client_type: 'company', is_inactive: false }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.permission.mockResolvedValue(false);
    expect(JSON.stringify(await getAllClientsForProjects())).toBe('[]');
    expect(state.queryTable).not.toHaveBeenCalled();
    expect(state.logoUrls).not.toHaveBeenCalled();

    state.permission.mockResolvedValue(true);
    state.clientDecisions.set('c1', { allowed: false, redactedFields: [] });
    await expect(getAllClientsForProjects()).resolves.toEqual([]);
  });

  it('getAllClientsForProjects masks returned picker fields and omits clients whose names are redacted', async () => {
    state.clientRows = [
      { client_id: 'c1', client_name: 'Acme', client_type: 'company', is_inactive: false },
      { client_id: 'c2', client_name: 'Hidden', client_type: 'company', is_inactive: false },
    ];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_type'] });
    state.clientDecisions.set('c2', { allowed: true, redactedFields: ['client_name'] });

    await expect(getAllClientsForProjects()).resolves.toEqual([{
      client_id: 'c1', client_name: 'Acme', client_type: null, is_inactive: false, logoUrl: null,
    }]);
    expect(state.logoUrls).toHaveBeenCalledWith(['c1'], 't1');
  });

  it.each([
    ['logoUrl', ['logoUrl']],
    ['properties.logo', ['properties.logo']],
    ['logo alias', ['logo']],
    ['client_name identity alias', ['client_name']],
  ])('getAllClientsForProjects with %s redaction never serializes the real logo', async (_name, redactedFields) => {
    state.clientRows = [{ client_id: 'c1', client_name: 'Acme', client_type: 'company', is_inactive: false }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields });
    state.logoUrls.mockResolvedValue(new Map([['c1', 'https://cdn.example.test/acme-secret.png']]));

    const result = await getAllClientsForProjects();
    if (_name === 'client_name identity alias') expect(result).toEqual([]);
    else expect(result).toEqual([{ client_id: 'c1', client_name: 'Acme', client_type: 'company', is_inactive: false, logoUrl: null }]);
    expect(state.logoUrls).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('https://cdn.example.test/acme-secret.png');
  });

  it('verifies saved-view references by ID within the tenant, independent of picker pages', async () => {
    state.usePickerQuery = true;
    state.clientRows = [...largeClientDirectory(), { tenant: 'other-tenant', client_id: 'deleted' }];
    for (const id of ['c-204', 'deleted']) {
      state.clientDecisions.set(id, { allowed: true, redactedFields: [] });
    }

    await expect(isSavedProjectViewClientObsolete('c-204')).resolves.toBe(false);
    await expect(isSavedProjectViewClientObsolete('deleted')).resolves.toBe(true);
    expect(state.pickerWhereIn.mock.calls).toEqual([
      ['c.client_id', ['c-204']],
      ['c.client_id', ['deleted']],
    ]);
    expect(state.logoUrls).not.toHaveBeenCalled();
  });

  it('keeps saved-view references whose absence cannot be confirmed under client authorization', async () => {
    state.usePickerQuery = true;
    await expect(isSavedProjectViewClientObsolete('denied')).resolves.toBe(false);
    state.clientDecisions.set('hidden', { allowed: true, redactedFields: ['fields.client_name'] });
    await expect(isSavedProjectViewClientObsolete('hidden')).resolves.toBe(false);
    state.clientDecisions.set('scoped', { allowed: true, redactedFields: [] });
    state.pickerScopeIds = [];
    await expect(isSavedProjectViewClientObsolete('scoped')).resolves.toBe(false);
    state.pickerScopeIds = null;
    state.permission.mockImplementation(async (_user, resource) => resource !== 'client');
    await expect(isSavedProjectViewClientObsolete('scoped')).resolves.toBe(false);
    expect(state.queryTable).not.toHaveBeenCalled();
  });

  it('serializes only permitted picker fields for scoped and record-authorized clients', async () => {
    state.clientRows = [
      { client_id: 'c1', client_name: 'Visible client', client_type: 'RESTRICTED-TYPE', is_inactive: false, properties: { billing: 'PRIVATE-BILLING' } },
      { client_id: 'c2', client_name: 'Open', client_type: 'company', is_inactive: false, notes: 'PRIVATE-NOTES' },
      { client_id: 'c3', client_name: 'HIDDEN-CLIENT-NAME', client_type: 'company', is_inactive: false },
      { client_id: 'c4', client_name: 'RECORD-DENIED-CLIENT', client_type: 'company', is_inactive: false },
      { client_id: 'c5', client_name: 'OUT-OF-SCOPE-CLIENT', client_type: 'company', is_inactive: false },
    ];
    state.pickerScopeIds = ['c1', 'c2', 'c3', 'c4'];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_type', 'clients.properties.logo'] });
    state.clientDecisions.set('c2', { allowed: true, redactedFields: [] });
    state.clientDecisions.set('c3', { allowed: true, redactedFields: ['client_name'] });
    state.clientDecisions.set('c4', { allowed: false, redactedFields: [] });
    state.clientDecisions.set('c5', { allowed: true, redactedFields: [] });
    state.logoUrls.mockResolvedValue(new Map([
      ['c1', 'https://cdn.example.test/RESTRICTED-LOGO.png'],
      ['c2', 'https://cdn.example.test/open.png'],
      ['c3', 'https://cdn.example.test/HIDDEN-LOGO.png'],
    ]));

    const serialized = JSON.stringify(await getAllClientsForProjects());
    expect(JSON.parse(serialized)).toEqual([
      { client_id: 'c1', client_name: 'Visible client', client_type: null, is_inactive: false, logoUrl: null },
      { client_id: 'c2', client_name: 'Open', client_type: 'company', is_inactive: false, logoUrl: 'https://cdn.example.test/open.png' },
    ]);
    expect(serialized).not.toMatch(/RESTRICTED-|PRIVATE-|HIDDEN-|RECORD-DENIED-|OUT-OF-SCOPE-/);
    expect(state.logoUrls).toHaveBeenCalledWith(['c2'], 't1');
  });

  it('getProjectClientQuickView restores detailed data only after coarse and record authorization, then masks fields', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.phone_no', 'fields.email', 'client_name'] });
    state.getQuickViewClient.mockResolvedValue({
      client_id: 'c1', client_name: 'Acme', phone_no: '555-0100', location_email: 'secret@example.test',
      logoUrl: '/logo.png', logoWideUrl: '/wide.png',
    });

    await expect(getProjectClientQuickView('c1')).resolves.toEqual({
      client_id: 'c1', client_name: null, phone_no: null, location_email: null, logoUrl: null, logoWideUrl: null,
      quickViewAccess: { redactedFields: ['fields.phone_no', 'fields.email', 'client_name'], writeRestrictedFields: [], canUpdate: true, canDelete: true, canManageLocations: true, canCreateTicket: false },
    });
    expect(state.permission).toHaveBeenCalledWith(state.user, 'client', 'read', expect.anything());
    expect(state.getQuickViewClient).toHaveBeenCalledWith('c1');
  });

  it('returns minimal scoped contact options without hidden client identity or logo canaries', async () => {
    state.clientRows = [{ client_id: 'c1', client_name: 'CLIENT-NAME-CANARY' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_name', 'logoUrl', 'logoWideUrl'] });
    state.contactRows = [{
      contact_name_id: 'contact-1', full_name: 'Visible contact', email: 'contact@example.test', client_id: 'c1', is_inactive: false,
      client_name: 'CLIENT-NAME-CANARY', client_logo_url: 'CLIENT-LOGO-CANARY', private_client_field: 'PRIVATE-CANARY',
    }];

    const options = await getProjectClientQuickViewContacts('c1');

    expect(options).toEqual([{
      contact_name_id: 'contact-1', full_name: 'Visible contact', email: 'contact@example.test',
    }]);
    expect(JSON.stringify(options)).not.toContain('CLIENT-NAME-CANARY');
    expect(JSON.stringify(options)).not.toContain('CLIENT-LOGO-CANARY');
    expect(JSON.stringify(options)).not.toContain('PRIVATE-CANARY');
    expect(state.logoUrls).not.toHaveBeenCalled();
    expect(state.getQuickViewClient).not.toHaveBeenCalled();
  });

  it('denies contact-picker reads before querying options when contact access is denied', async () => {
    state.clientRows = [{ client_id: 'c1', client_name: 'Acme' }];
    state.permission.mockImplementation(async (_user: any, resource: string, action: string) => !(resource === 'contact' && action === 'read'));

    await expect(getProjectClientQuickViewContacts('c1')).rejects.toThrow('Permission denied: Cannot read contacts');
    expect(state.queryTable).not.toHaveBeenCalledWith('contacts');
  });

  it('keeps contact picker options inside client and source-project scope', async () => {
    state.clientRows = [{ client_id: 'c1', client_name: 'Acme' }];
    state.clientScopePermitted = false;
    await expect(getProjectClientQuickViewContacts('c1')).resolves.toEqual([]);
    expect(state.queryTable).not.toHaveBeenCalledWith('contacts');

    state.clientScopePermitted = true;
    state.projectRows = [];
    await expect(getProjectClientQuickViewContacts('c1', 'project-out-of-scope'))
      .rejects.toThrow('Permission denied: Cannot read project client');
    expect(state.queryTable).not.toHaveBeenCalledWith('contacts');
  });

  it('getProjectClientQuickView rejects coarse and record denial before loading details, including direct action calls', async () => {
    state.permission.mockResolvedValue(false);
    await expect(getProjectClientQuickView('c1')).rejects.toThrow('Permission denied: Cannot read clients');
    expect(state.queryTable).not.toHaveBeenCalled();
    expect(state.getQuickViewClient).not.toHaveBeenCalled();

    state.permission.mockResolvedValue(true);
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: false, redactedFields: [] });
    await expect(getProjectClientQuickView('c1')).rejects.toThrow('Permission denied: Cannot read clients');
    expect(state.getQuickViewClient).not.toHaveBeenCalled();
  });

  it.each([
    ['client identifier', ['fields.client_id']],
    ['client resource', ['clients']],
    ['wildcard', ['*']],
  ])('getProjectClientQuickView rejects details when the %s is hidden', async (_label, redactedFields) => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields });
    await expect(getProjectClientQuickView('c1')).rejects.toThrow('Permission denied: Cannot read clients');
    expect(state.getQuickViewClient).not.toHaveBeenCalled();
  });

  it('does not reconstruct a project-redacted client name through direct quick-view loader invocation', async () => {
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: 'c1' }];
    state.clientRows = [{ client_id: 'c1' }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['fields.client_name'] });
    state.getMaskedByIds.mockImplementation(async (_trx, _tenant, ids: string[], fields: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: fields.some((field) => field.includes('client_name')) ? null : 'Acme',
    })));

    await expect(getProjectClientQuickView('c1', 'p1')).rejects.toThrow('Permission denied: Cannot read project client');
    expect(state.getQuickViewClient).not.toHaveBeenCalled();
  });

  it('keeps Industry readable, rejects mixed update-restricted client edits, and persists a permitted patch', async () => {
    state.clientRows = [{
      client_id: 'c1', client_name: 'Acme', url: 'https://private.example',
      properties: { industry: 'Manufacturing', website: 'https://private.example', notes: 'keep' },
    }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['properties.website'] });
    state.clientUpdates.set('c1', { allowed: true, redactedFields: ['properties.industry'] });
    state.getQuickViewClient.mockImplementation(async () => state.clientRows[0]);
    state.updateQuickViewClient.mockImplementation(async (_id, patch) => {
      const row = state.clientRows[0];
      Object.assign(row, { ...patch, properties: { ...row.properties, ...patch.properties } });
      return row;
    });

    for (const patch of [
      { properties: { industry: 'Retail' } },
      { client_name: 'Renamed', properties: { industry: 'Retail', notes: 'Changed' } },
    ]) {
      expect(await updateProjectClientQuickView('c1', patch)).toMatchObject({
        actionError: expect.stringContaining('properties.industry'),
      });
    }
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
    expect(state.clientRows[0]).toMatchObject({ client_name: 'Acme', properties: { industry: 'Manufacturing', notes: 'keep' } });

    expect(await getProjectClientQuickView('c1')).toMatchObject({
      properties: { industry: 'Manufacturing', website: null },
      quickViewAccess: { redactedFields: ['properties.website'], writeRestrictedFields: ['properties.industry'] },
    });
    const result = await updateProjectClientQuickView('c1', { client_name: 'Renamed' });
    expect(result).toMatchObject({ client_name: 'Renamed', properties: { industry: 'Manufacturing', website: null } });
    expect(await getProjectClientQuickView('c1')).toEqual(result);
    expect(state.updateQuickViewClient.mock.calls[0][1]).not.toHaveProperty('properties');
    expect(state.clientRows[0].properties.website).toBe('https://private.example');
  });

  it('rejects the whole client patch when Industry becomes read-restricted after opening Quick View', async () => {
    const stored = { client_id: 'c1', client_name: 'Acme', properties: { industry: 'Manufacturing' } };
    state.clientRows = [stored];
    const project = { project_id: 'p1', client_id: 'c1', client_name: 'Acme' };
    state.projectRows = [project];
    state.getByIds.mockResolvedValue([project]);
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.clientUpdates.set('c1', { allowed: true, redactedFields: [] });
    state.getQuickViewClient.mockImplementation(async () => stored);
    state.updateQuickViewClient.mockImplementation(async (_id, patch) => Object.assign(stored, patch));

    expect(await getProjectClientQuickView('c1', 'p1')).toMatchObject({
      properties: { industry: 'Manufacturing' }, quickViewAccess: { canUpdate: true },
    });
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['properties.industry'] });
    state.getQuickViewClient.mockClear();
    await expect(updateProjectClientQuickView('c1', {
      client_name: 'Renamed', properties: { industry: 'Retail' },
    }, 'p1')).resolves.toHaveProperty('actionError', expect.stringMatching(/properties\.industry.*Reload/));
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
    expect(state.getQuickViewClient).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ client_name: 'Acme', properties: { industry: 'Manufacturing' } });

    expect(await getProjectClientQuickView('c1', 'p1')).toMatchObject({
      properties: { industry: null }, quickViewAccess: { canUpdate: true, writeRestrictedFields: [] },
    });
    expect(await updateProjectClientQuickView('c1', { client_name: 'Renamed' }, 'p1')).toMatchObject({
      client_name: 'Renamed', properties: { industry: null },
    });
    expect(state.updateQuickViewClient).toHaveBeenCalledOnce();
    expect(stored.properties.industry).toBe('Manufacturing');
  });

  it('rejects the whole location patch when Location Name becomes read-restricted after opening Quick View', async () => {
    const stored = { location_id: 'l1', client_id: 'c1', location_name: 'HQ', city: 'Seattle', is_active: true };
    state.locationRows = [stored];
    state.clientRows = [{ client_id: 'c1' }];
    const project = { project_id: 'p1', client_id: 'c1', client_name: 'Acme' };
    state.projectRows = [project];
    state.getByIds.mockResolvedValue([project]);
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.clientUpdates.set('c1', { allowed: true, redactedFields: [] });
    state.updateQuickViewLocation.mockImplementation(async (_id, patch) => Object.assign(stored, patch));

    expect(await getProjectClientLocationsQuickView('c1', 'p1')).toMatchObject([{ location_name: 'HQ', city: 'Seattle' }]);
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_locations.location_name'] });
    await expect(updateProjectClientLocationQuickView('c1', 'l1', {
      location_name: 'West Office', city: 'Tacoma',
    }, 'p1')).resolves.toHaveProperty('actionError', expect.stringMatching(/location_name.*Reload/));
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ location_name: 'HQ', city: 'Seattle' });

    expect(await getProjectClientLocationsQuickView('c1', 'p1')).toMatchObject([{
      location_name: null, city: 'Seattle', redactedFields: ['location_name'], writeRestrictedFields: [],
    }]);
    await expect(updateProjectClientLocationQuickView('c1', 'l1', { city: 'Tacoma' }, 'p1')).resolves.toBeUndefined();
    expect(state.updateQuickViewLocation).toHaveBeenCalledExactlyOnceWith('l1', { city: 'Tacoma' });
    expect(stored).toMatchObject({ location_name: 'HQ', city: 'Tacoma' });
  });

  it.each(['read', 'update'])('supplies %s creation restrictions without location rows and rejects a submitted restricted optional field', async (restriction) => {
    const data = {
      client_id: 'c1', address_line1: '99 New St', city: 'Tacoma',
      country_code: 'US', country_name: 'United States', is_default: true,
    };
    state.clientRows = [{ client_id: 'c1' }];
    const fields = ['fields.client_locations.location_name'];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: restriction === 'read' ? fields : [] });
    state.clientUpdates.set('c1', { allowed: true, redactedFields: restriction === 'update' ? fields : [] });
    state.getQuickViewClient.mockResolvedValue({ client_id: 'c1', client_name: 'Acme' });
    state.createQuickViewLocation.mockImplementation(async (_id, patch) => {
      const location = { ...patch, location_id: 'new-location', is_active: true };
      state.locationRows.push(location);
      return location;
    });

    expect(await getProjectClientLocationsQuickView('c1')).toEqual([]);
    expect(await getProjectClientQuickView('c1')).toMatchObject({
      quickViewAccess: { canManageLocations: true, [restriction === 'read' ? 'redactedFields' : 'writeRestrictedFields']: fields },
    });
    expect(await mutateProjectClientLocationQuickView('c1', { kind: 'create', data: { ...data, location_name: '' } }))
      .toMatchObject({ actionError: expect.stringContaining('location_name') });
    expect(state.createQuickViewLocation).not.toHaveBeenCalled();
    expect(state.locationRows).toEqual([]);

    await expect(mutateProjectClientLocationQuickView('c1', { kind: 'create', data })).resolves.toBeUndefined();
    expect(state.createQuickViewLocation).toHaveBeenCalledExactlyOnceWith('c1', data);
    expect(await getProjectClientLocationsQuickView('c1')).toMatchObject([{
      location_id: 'new-location', city: 'Tacoma', is_default: true,
    }]);
  });

  it('keeps the location name readable, rejects restricted and mixed patches, and refreshes permitted edits', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_locations.email'] });
    state.clientUpdates.set('c1', { allowed: true, redactedFields: ['client_locations.location_name'] });
    const stored = { location_id: 'l1', client_id: 'c1', location_name: 'HQ', notes: 'Old', email: 'private@example.test', is_active: true };
    state.locationRows = [stored];
    state.updateQuickViewLocation.mockImplementation(async (_id, patch) => Object.assign(stored, patch));

    for (const patch of [{ location_name: 'Rejected' }, { location_name: 'Rejected', notes: 'Mixed' }]) {
      expect(await updateProjectClientLocationQuickView('c1', 'l1', patch)).toMatchObject({
        actionError: expect.stringContaining('location_name'),
      });
    }
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ location_name: 'HQ', notes: 'Old', email: 'private@example.test' });

    expect(await getProjectClientLocationsQuickView('c1')).toMatchObject([{
      location_name: 'HQ', email: null, redactedFields: ['email'], writeRestrictedFields: ['location_name'],
    }]);
    await expect(updateProjectClientLocationQuickView('c1', 'l1', { notes: 'Permitted' })).resolves.toBeUndefined();
    expect(stored.notes).toBe('Permitted');
    expect(await getProjectClientLocationsQuickView('c1')).toMatchObject([{
      location_name: 'HQ', notes: 'Permitted', email: null, writeRestrictedFields: ['location_name'],
    }]);
  });

  it('preserves hidden and omitted billing fields and returns a masked row after a visible-field edit', async () => {
    state.clientRows = [{ client_id: 'c1', billing_contact_id: 'billing-1', billing_email: 'billing@example.test' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.tax_id_number', 'fields.billing_email'] });
    state.getQuickViewClient.mockResolvedValue({
      client_id: 'c1', client_name: 'Changed name', tax_id_number: 'SECRET-TAX', billing_email: 'SECRET-BILLING',
      billing_contact_id: 'billing-1', properties: {},
    });
    state.updateQuickViewClient.mockResolvedValue({
      client_id: 'c1', client_name: 'Changed name', tax_id_number: 'SECRET-TAX', billing_email: 'SECRET-BILLING',
    });

    await expect(updateProjectClientQuickView('c1', {
      client_name: 'Changed name', tax_id_number: null, billing_email: null,
    })).resolves.toHaveProperty('actionError', expect.stringContaining('tax_id_number'));
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();

    const result = await updateProjectClientQuickView('c1', { client_name: 'Changed name' });

    expect(state.updateQuickViewClient).toHaveBeenCalledWith(
      'c1', { client_name: 'Changed name' },
    );
    expect(result).toMatchObject({ client_id: 'c1', client_name: 'Changed name', tax_id_number: null, billing_email: null });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('preserves the stored client name when a permitted field is updated under name redaction', async () => {
    state.clientRows = [{
      client_id: 'c1', client_name: 'Stored client name', client_type: 'company',
      properties: { industry: 'Old industry' }, billing_contact_id: null, billing_email: null,
    }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['client_name'] });
    state.getQuickViewClient.mockImplementation(async () => ({
      ...state.clientRows[0], properties: { ...state.clientRows[0].properties },
    }));
    state.updateQuickViewClient.mockImplementation(async (_id: string, patch: any) => {
      state.clientRows[0] = { ...state.clientRows[0], ...patch,
        properties: { ...state.clientRows[0].properties, ...patch.properties } };
      return { client_id: 'c1' };
    });

    const initial = await getProjectClientQuickView('c1');
    expect(initial).toMatchObject({ client_id: 'c1', client_name: null, properties: { industry: 'Old industry' } });
    const saved = await updateProjectClientQuickView('c1', { properties: { industry: 'Updated industry' } } as any);

    expect(state.updateQuickViewClient).toHaveBeenCalledWith('c1', expect.objectContaining({
      properties: { industry: 'Updated industry' },
    }));
    expect(state.updateQuickViewClient.mock.calls[0][1]).not.toHaveProperty('client_name');
    expect(state.clientRows[0].client_name).toBe('Stored client name');
    expect(state.clientRows[0].properties).toEqual({ industry: 'Updated industry' });
    expect(saved).toMatchObject({ client_id: 'c1', client_name: null, properties: { industry: 'Updated industry' } });
    expect(JSON.stringify(saved)).not.toContain(state.clientRows[0].client_name);
  });

  it.each([
    ['nested website path', ['properties.website']],
    ['url alias', ['url']],
    ['fields-prefixed url alias', ['fields.url']],
    ['clients-prefixed url alias', ['clients.url']],
  ])('updates Industry while preserving and masking website for %s redaction', async (_label, redactedFields) => {
    const stored = { website: 'https://stored.example', industry: 'Old industry', notes: 'keep me' };
    state.clientRows = [{ client_id: 'c1', properties: stored, url: stored.website, billing_contact_id: null, billing_email: null }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields });
    state.getQuickViewClient.mockImplementation(async () => ({
      client_id: 'c1', properties: { ...(state.clientRows[0].properties as object) }, url: state.clientRows[0].url,
    }));
    state.updateQuickViewClient.mockImplementation(async (_id: string, patch: any) => {
      state.clientRows[0].properties = { ...state.clientRows[0].properties, ...patch.properties };
      state.clientRows[0].url = patch.url ?? state.clientRows[0].url;
      return { client_id: 'c1' };
    });

    const initial = await getProjectClientQuickView('c1');
    expect(initial?.properties).toEqual({ website: null, industry: 'Old industry', notes: 'keep me' });

    await expect(updateProjectClientQuickView('c1', {
      url: 'https://attacker-url.example',
      properties: { website: 'https://attacker.example', industry: 'Updated industry' },
    })).resolves.toHaveProperty('actionError', expect.stringContaining('url'));
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
    expect(state.clientRows[0].properties).toEqual(stored);

    const saved = await updateProjectClientQuickView('c1', { properties: { industry: 'Updated industry' } });

    expect(state.updateQuickViewClient).toHaveBeenCalledWith('c1', expect.objectContaining({
      properties: { industry: 'Updated industry' },
    }));
    expect(state.clientRows[0].properties).toEqual({ website: 'https://stored.example', industry: 'Updated industry', notes: 'keep me' });
    expect(saved?.properties).toEqual({ website: null, industry: 'Updated industry', notes: 'keep me' });
    expect(JSON.stringify(saved)).not.toContain('https://stored.example');
    expect(JSON.stringify(saved)).not.toContain('https://attacker.example');
    expect(JSON.stringify(saved)).not.toContain('https://attacker-url.example');
    const subsequentRead = await getProjectClientQuickView('c1');
    expect(subsequentRead?.properties).toEqual({ website: null, industry: 'Updated industry', notes: 'keep me' });
    expect(JSON.stringify(subsequentRead)).not.toContain('https://stored.example');
  });

  it.each([
    ['properties parent', ['properties']],
    ['fields.properties parent', ['fields.properties']],
  ])('preserves all nested values for %s redaction', async (_label, redactedFields) => {
    const stored = { website: 'https://stored.example', industry: 'Stored industry', notes: 'keep me' };
    state.clientRows = [{ client_id: 'c1', properties: stored, url: stored.website, billing_contact_id: null, billing_email: null }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields });
    state.getQuickViewClient.mockImplementation(async () => ({
      client_id: 'c1', properties: { ...state.clientRows[0].properties }, url: state.clientRows[0].url,
    }));
    state.updateQuickViewClient.mockImplementation(async (_id: string, patch: any) => {
      state.clientRows[0].properties = { ...state.clientRows[0].properties, ...patch.properties };
      state.clientRows[0].url = patch.url ?? state.clientRows[0].url;
      return { client_id: 'c1' };
    });

    const read = await getProjectClientQuickView('c1');
    expect(read?.properties).toEqual({ website: null, industry: null, notes: null });
    expect(read?.url).toBeNull();

    await expect(updateProjectClientQuickView('c1', {
      properties: { website: 'https://attacker.example', industry: 'Forged industry', notes: 'forged' },
    })).resolves.toHaveProperty('actionError', expect.stringContaining('properties'));
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
    expect(state.clientRows[0].properties).toEqual(stored);
    expect(state.clientRows[0].url).toBe('https://stored.example');
  });

  it('continues to apply unrestricted nested-property edits', async () => {
    state.clientRows = [{ client_id: 'c1', properties: { industry: 'Old', notes: 'keep' }, billing_contact_id: null, billing_email: null }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.getQuickViewClient.mockImplementation(async () => ({ client_id: 'c1', properties: state.clientRows[0].properties }));
    state.updateQuickViewClient.mockImplementation(async (_id: string, patch: any) => {
      state.clientRows[0].properties = { ...state.clientRows[0].properties, ...patch.properties };
      return { client_id: 'c1' };
    });

    await updateProjectClientQuickView('c1', { properties: { industry: 'Updated', custom: 'value' } } as any);
    expect(state.clientRows[0].properties).toEqual({ industry: 'Updated', notes: 'keep', custom: 'value' });
  });

  it('requires client:update before the quick-view mutation runs', async () => {
    state.permission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      resource !== 'client' || action !== 'update');

    await expect(updateProjectClientQuickView('c1', { client_name: 'Changed name' }))
      .resolves.toEqual({ permissionError: 'Permission denied: Cannot update clients' });
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
  });

  it('requires client-record read authorization before the quick-view mutation runs', async () => {
    state.clientRows = [{ client_id: 'c1', billing_contact_id: null, billing_email: null }];
    state.clientDecisions.set('c1', { allowed: false, redactedFields: [] });

    await expect(updateProjectClientQuickView('c1', { client_name: 'Changed name' }))
      .resolves.toEqual({ permissionError: 'Permission denied: Cannot read clients' });
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
  });

  it('does not mutate through a project whose client name is redacted', async () => {
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: 'c1' }];
    state.clientRows = [{ client_id: 'c1', billing_contact_id: null, billing_email: null }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['fields.client_name'] });
    state.getMaskedByIds.mockImplementation(async (_trx, _tenant, ids: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: null,
    })));

    await expect(updateProjectClientQuickView('c1', { client_name: 'Changed name' }, 'p1'))
      .resolves.toEqual({ permissionError: 'Permission denied: Cannot read project client' });
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'pending'])('returns secure location rows with a %s contact decision', async (mode) => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.locationRows = [{ location_id: 'l1', client_id: 'c1', location_name: 'HQ', is_active: true }];
    state.locationContactRows = [
      { location_id: 'l1', client_id: 'c1', contact_name_id: 'private-contact', full_name: 'Contact canary' },
    ];
    let releaseContact!: (decision: { allowed: boolean; redactedFields: string[] }) => void;
    if (mode === 'pending') {
      state.contactDecision.mockReturnValue(new Promise((resolve) => { releaseContact = resolve; }));
    } else {
      state.contactDecision.mockRejectedValue(new Error('Contact decision unavailable'));
    }

    let rows: unknown;
    let failure: unknown;
    const roster = getProjectClientLocationContactsQuickView('c1').then(
      (result) => result,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(state.contactDecision).toHaveBeenCalledOnce());
    const locations = getProjectClientLocationsQuickView('c1').then(
      (result) => { rows = result; },
      (error) => { failure = error; },
    );
    try {
      await vi.waitFor(() => expect(rows ?? failure).toEqual([expect.objectContaining({ location_name: 'HQ' })]));
      expect(JSON.stringify(rows)).not.toMatch(/private-contact|Contact canary/);
    } finally {
      releaseContact?.({ allowed: false, redactedFields: [] });
      await locations;
    }
    expect(await roster).toEqual(mode === 'pending' ? {} : new Error('Contact decision unavailable'));
  });

  it.each(['rejected', 'pending'])('hydrates the drawer and saves a location with a %s stored-contact decision', async (mode) => {
    const properties = { primary_contact_id: 'private-contact', primary_contact_name: 'Stored contact canary' };
    state.clientRows = [{ client_id: 'c1', properties }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.getQuickViewClient.mockResolvedValue(state.clientRows[0]);
    state.locationRows = [{ location_id: 'l1', client_id: 'c1', location_name: 'HQ', is_active: true }];
    state.updateQuickViewLocation.mockImplementation(async (_id, patch) => Object.assign(state.locationRows[0], patch));
    state.contactRows = [{ contact_name_id: 'private-contact', full_name: 'Contact canary', client_id: 'c1' }];
    let releaseContact: (() => void) | undefined;
    if (mode === 'pending') {
      state.contactDecision.mockReturnValue(new Promise((resolve) => {
        releaseContact = () => resolve({ allowed: false, redactedFields: [] });
      }));
    } else {
      state.contactDecision.mockRejectedValue(new Error('Contact decision unavailable'));
    }

    const roster = getProjectClientQuickViewContacts('c1').catch((error: unknown) => error);
    await vi.waitFor(() => expect(state.contactDecision).toHaveBeenCalledOnce());

    let result: unknown;
    const hydration = getProjectClientQuickView('c1').then(
      (client) => { result = client; },
      (error: unknown) => { result = error; },
    );
    try {
      await vi.waitFor(() => expect(result).toMatchObject({
        client_id: 'c1', quickViewAccess: { canManageLocations: true },
      }));
      expect(JSON.stringify(result)).not.toMatch(/private-contact|contact canary/i);
      await updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'Updated HQ' });
      expect(state.locationRows[0].location_name).toBe('Updated HQ');
      expect(state.clientRows[0].properties).toEqual(properties);
      expect(state.contactDecision).toHaveBeenCalledOnce();
    } finally {
      releaseContact?.();
    }
    await hydration;
    expect(await roster).toEqual(mode === 'pending' ? [] : new Error('Contact decision unavailable'));
  });

  it('loads masked location rows only after client-record and source-project authorization', async () => {
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: 'c1' }];
    state.clientRows = [{ client_id: 'c1' }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    state.getByIds.mockImplementation(async (_trx, _tenant, ids: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: 'Acme',
    })));
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.email', 'fields.phone_no', 'fields.address'] });
    state.getMaskedByIds.mockImplementation(async (_trx, _tenant, ids: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: 'Acme',
    })));
    state.locationRows = [{
      location_id: 'l1', client_id: 'c1', location_name: 'HQ', email: 'SECRET-EMAIL', phone: 'SECRET-PHONE',
      phone_extension: '88', fax: 'SECRET-FAX', address_line1: 'SECRET-STREET', city: 'SECRET-CITY',
      state_province: 'SECRET-STATE', postal_code: 'SECRET-ZIP', country_code: 'US', country_name: 'USA',
      region_code: 'SECRET-REGION', is_default: true,
    }];

    const result = await getProjectClientLocationsQuickView('c1', 'p1');

    expect(result).toEqual([expect.objectContaining({
      location_name: 'HQ', email: null, phone: null, phone_extension: null, fax: null,
      address_line1: null, city: null, state_province: null, postal_code: null,
      country_code: null, country_name: null, region_code: null,
    })]);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(result?.[0].redactedFields).toEqual(expect.arrayContaining(['email', 'phone', 'address_line1', 'city', 'country_code']));
    expect(state.queryTable).toHaveBeenCalledWith('client_locations');
  });

  it.each([
    ['fields.client_locations.email', 'email'],
    ['fields.notes', 'notes'],
    ['fields.location_phone', 'phone'],
    ['fields.location_address', 'address_line1'],
  ])('carries the %s field mask to the form and preserves it on writes', async (redaction, field) => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [redaction] });
    state.locationRows = [{ location_id: 'l1', client_id: 'c1', location_name: 'HQ', [field]: 'PRIVATE' }];
    const rows = await getProjectClientLocationsQuickView('c1');
    expect(rows?.[0]).toMatchObject({ [field]: null, redactedFields: expect.arrayContaining([field]) });

    await expect(updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'Renamed', [field]: '' }))
      .resolves.toHaveProperty('actionError', expect.stringContaining(field));
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    await updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'Renamed' });
    expect(state.updateQuickViewLocation).toHaveBeenCalledWith('l1', { location_name: 'Renamed' });
  });

  it.each(['fields.client_locations', 'fields.client_locations.location_id', 'fields.client_locations.client_id'])(
    'does not expose a location whose identity or resource is hidden by %s', async (redaction) => {
      state.clientRows = [{ client_id: 'c1' }];
      state.clientDecisions.set('c1', { allowed: true, redactedFields: [redaction] });
      await expect(getProjectClientLocationsQuickView('c1')).resolves.toEqual([]);
      expect(state.queryTable).not.toHaveBeenCalledWith('client_locations');
      await expect(updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'Renamed' }))
        .rejects.toThrow('Permission denied');
      expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    },
  );

  it('never forwards caller-supplied location identity or projection metadata into the writer', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.locationRows = [{ location_id: 'l1', client_id: 'c1' }];
    await updateProjectClientLocationQuickView('c1', 'l1', {
      location_name: 'Renamed', client_id: 'other-client', tenant: 'other-tenant',
      location_id: 'other-location', redactedFields: [],
    } as any);
    expect(state.updateQuickViewLocation).toHaveBeenCalledWith('l1', { location_name: 'Renamed' });
  });

  it('does not return locations after coarse client-read denial', async () => {
    state.permission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      !(resource === 'client' && action === 'read'));

    await expect(getProjectClientLocationsQuickView('c1', 'p1')).rejects.toThrow('Permission denied: Cannot read clients');
    expect(state.queryTable).not.toHaveBeenCalledWith('client_locations');
  });

  it('does not return locations after client-record or source-project denial', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: false, redactedFields: [] });
    await expect(getProjectClientLocationsQuickView('c1')).rejects.toThrow('Permission denied: Cannot read clients');
    await expect(getProjectClientLocationContactsQuickView('c1')).rejects.toThrow('Permission denied: Cannot read clients');
    expect(state.queryTable).not.toHaveBeenCalledWith('client_locations');

    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: 'c1' }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: ['fields.client_name'] });
    state.getMaskedByIds.mockImplementation(async (_trx, _tenant, ids: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: null,
    })));
    await expect(getProjectClientLocationsQuickView('c1', 'p1')).rejects.toThrow('Permission denied: Cannot read project client');
    await expect(getProjectClientLocationContactsQuickView('c1', 'p1')).rejects.toThrow('Permission denied: Cannot read project client');
    expect(state.queryTable).not.toHaveBeenCalledWith('client_locations');
  });

  it('preserves redacted location fields when a permitted location edit saves visible changes', async () => {
    state.projectRows = [{ project_id: 'p1', assigned_to: null, client_id: 'c1' }];
    state.clientRows = [{ client_id: 'c1' }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    state.getByIds.mockImplementation(async (_trx, _tenant, ids: string[]) => ids.map((project_id) => ({
      project_id, client_id: 'c1', client_name: 'Acme',
    })));
    state.locationRows = [{ location_id: 'l1', client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.email', 'fields.phone_no', 'fields.address'] });
    state.updateQuickViewLocation.mockResolvedValue({ location_id: 'l1', email: 'SECRET-EMAIL' });

    await expect(updateProjectClientLocationQuickView('c1', 'l1', {
      location_name: 'HQ Updated', email: '', phone: '', address_line1: '', city: '',
    }, 'p1')).resolves.toHaveProperty('actionError', expect.stringContaining('email'));
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    await expect(updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'HQ Updated' }, 'p1')).resolves.toBeUndefined();
    expect(state.updateQuickViewLocation).toHaveBeenCalledWith('l1', { location_name: 'HQ Updated' });
  });

  it('projects the location roster through client, contact scope, record and field decisions', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.locationRows = [{ location_id: 'l1', client_id: 'c1', is_active: true }];
    state.locationContactRows = [
      { location_id: 'l1', client_id: 'c1', contact_name_id: 'c-visible', full_name: 'Visible contact', is_primary: true },
      { location_id: 'l1', client_id: 'c1', contact_name_id: 'c-hidden', full_name: 'Hidden name' },
      { location_id: 'l1', client_id: 'c1', contact_name_id: 'c-denied', full_name: 'Denied contact' },
      { location_id: 'l1', client_id: 'c-other', contact_name_id: 'c-other', full_name: 'Other client' },
      { location_id: 'l2', client_id: 'c1', contact_name_id: 'c-other-location', full_name: 'Other location' },
    ];
    state.contactDecision.mockImplementation(async ({ contact_name_id }) => ({
      allowed: contact_name_id !== 'c-denied',
      redactedFields: contact_name_id === 'c-hidden' ? ['fields.contacts.full_name'] : ['fields.contact_locations.is_primary'],
    }));
    const read = () => getProjectClientLocationContactsQuickView('c1');
    expect(await read()).toEqual({
      l1: [{ contact_name_id: 'c-visible', full_name: 'Visible contact', is_primary: null }],
    });
    state.contactScope = false;
    expect(await read()).toEqual({});
    state.contactScope = true;
    state.permission.mockImplementation(async (_user, resource) => !['contact', 'asset'].includes(resource));
    expect(await read()).toEqual({});
    expect((await getProjectClientLocationsQuickView('c1'))?.[0].quickViewResources).toEqual({ canReadEquipment: false });
    state.permission.mockResolvedValue(true);
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.client_locations.contacts'] });
    expect(await read()).toEqual({});
  });

  it('reauthorizes location equipment and masks assets before traversing equipment relationships', async () => {
    state.clientRows = [{ client_id: 'c1' }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.client_locations.location_name', 'fields.client_locations.city'] });
    state.locationRows = [{ location_id: 'l1', client_id: 'c1', is_active: true }];
    const candidates = [
      { asset_id: 'a1', client_id: 'c1', asset_name: 'Private asset name', asset_tag: 'Visible tag', serial_number: 'Private serial' },
      { asset_id: 'a2', client_id: 'c1', asset_name: 'Denied asset' },
      { asset_id: 'a3', client_id: 'other-client', asset_name: 'Other client asset' },
      { asset_id: 'a4', client_id: 'c1', asset_name: 'Hidden asset ID' },
    ];
    state.assetDecisions.mockImplementation(async (_trx, _tenant, _context, rows) => rows.flatMap((asset: typeof candidates[number]) =>
      asset.asset_id === 'a2' ? [] : [{ asset, redactedFields: asset.asset_id === 'a4'
        ? ['fields.assets.asset_id'] : ['fields.assets.name', 'fields.assets.serial_number'] }],
    ));
    state.equipment.mockImplementation(async (_trx, _tenant, _kind, _holder, { filterReadableAssets }) => ({
      holder: { holder_name: 'Private location', location_address: 'Private address' },
      assets: await filterReadableAssets(candidates),
      license_seats: [],
      summary: { license_seat_count: 0 },
    }));

    expect(await getProjectClientLocationEquipment('c1', 'l1')).toMatchObject({
      holder: { holder_name: 'Unnamed location', location_address: null },
      assets: [{ asset_id: 'a1', asset_name: null, asset_tag: 'Visible tag', serial_number: null }],
    });
    expect(state.equipment).toHaveBeenCalledWith(expect.anything(), 't1', 'location', 'l1', expect.anything());
    state.equipment.mockClear();
    const denial = { permissionError: 'Permission denied: Cannot read location equipment' };
    expect(await getProjectClientLocationEquipment('c1', 'unknown-location')).toEqual(denial);
    expect(await getProjectClientLocationEquipment('c1', 'l1', 'denied-project')).toEqual(denial);
    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.client_locations.equipment'] });
    expect(await getProjectClientLocationEquipment('c1', 'l1')).toEqual(denial);
    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    state.permission.mockImplementation(async (_user, resource) => resource !== 'asset');
    expect(await getProjectClientLocationEquipment('c1', 'l1')).toEqual(denial);
    expect(state.equipment).not.toHaveBeenCalled();
  });

  it('uses only authorized location fields for unnamed equipment holders and their print sheets', async () => {
    const { HolderEquipmentSheet } = await import('../../../assets/src/components/equipment/HolderEquipmentSheet');
    const address = '91 Address Canary Lane';
    state.clientRows = [{ client_id: 'c1' }];
    state.locationRows = [{
      location_id: 'l1', client_id: 'c1', is_active: true, location_name: null, address_line1: address,
    }];
    // The shared equipment loader uses the formatted address when the location has no name.
    state.equipment.mockResolvedValue({
      holder: {
        holder_kind: 'location', holder_id: 'l1', holder_name: address, location_address: address,
        client_id: 'c1', client_name: 'Client', email: null, generated_at: '2026-12-01T00:00:00Z',
      },
      assets: [{
        checkout_id: 'checkout1', asset_id: 'a1', asset_name: 'Held laptop', holder_kind: 'location',
        holder_id: 'l1', holder_name: address, client_id: 'c1', checked_out_at: '2026-12-01T00:00:00Z',
      }],
      license_seats: [], accessories: [], components: [],
      summary: { asset_count: 1, license_seat_count: 0, accessory_quantity_total: 0, component_quantity_total: 0 },
    });

    state.clientDecisions.set('c1', { allowed: true, redactedFields: ['fields.client_locations.address_line1'] });
    const restricted = await getProjectClientLocationEquipment('c1', 'l1');
    expect(JSON.stringify(restricted)).not.toContain(address);
    expect(restricted.holder).toMatchObject({ holder_name: 'Unnamed location', location_address: null });
    expect(restricted.assets).toMatchObject([{ asset_name: 'Held laptop', holder_name: 'Unnamed location' }]);
    const restrictedSheet = renderToStaticMarkup(createElement(HolderEquipmentSheet, { equipment: restricted }));
    expect(restrictedSheet).toContain('Unnamed location');
    expect(restrictedSheet).toContain('Held laptop');
    expect(restrictedSheet).not.toContain(address);

    state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
    const authorized = await getProjectClientLocationEquipment('c1', 'l1');
    expect(authorized.holder).toMatchObject({ holder_name: address, location_address: address });
    expect(authorized.assets).toMatchObject([{ holder_name: address }]);
    const authorizedSheet = renderToStaticMarkup(createElement(HolderEquipmentSheet, { equipment: authorized }));
    expect(authorizedSheet).toContain(`<h1>Equipment held — ${address}</h1>`);
  });

  it('requires client:update before a quick-view location edit reaches the existing writer', async () => {
    state.permission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
      !(resource === 'client' && action === 'update'));

    await expect(updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'HQ' }))
      .rejects.toThrow('Permission denied: Cannot update client locations');
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
  });

  it.each([
    ['wildcard resource redaction', ['*']],
    ['prefixed client name redaction', ['fields.client_name']],
    ['client identifier redaction', ['client_id']],
  ])('getAllClientsForProjects applies %s before exposing picker data or logos', async (_caseName, redactedFields) => {
    state.clientRows = [{ client_id: 'c1', client_name: 'Acme', client_type: 'company', is_inactive: false }];
    state.clientDecisions.set('c1', { allowed: true, redactedFields });

    await expect(getAllClientsForProjects()).resolves.toEqual([]);
    expect(state.logoUrls).not.toHaveBeenCalled();
  });

  it.each([
    'client_name', 'clientName', 'clients.client_name', 'projects.client_name', 'values.client_name',
    'fields.client_name', 'fields.clientName', 'fields.clients.client_name', 'fields.projects.clientName',
  ])('projects cannot serialize or resolve an association hidden by %s after loading', async (field) => {
    const project = { project_id: 'p1', project_name: 'Visible', client_id: 'client-canary', client_name: 'Private Client Canary' };
    state.projectRows = [project];
    state.clientRows = [{ client_id: 'client-canary', client_name: 'Private Client Canary' }];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [field] });
    state.clientDecisions.set('client-canary', { allowed: true, redactedFields: [] });
    state.getById.mockResolvedValue(project);
    state.getMaskedByIds.mockResolvedValue([project]);
    for (const response of [await getProjects(), await loadProjectListItemsByIds(['p1']), await getProject('p1'), await getProjectMetadata('p1'), await getProjectDetails('p1')]) {
      expect(JSON.stringify(response)).toContain('p1');
      expect(JSON.stringify(response)).not.toMatch(/client-canary|Private Client Canary/);
    }
    await expect(getProjectClientQuickView('client-canary', 'p1')).rejects.toThrow('Cannot read project client');
  });

  it('enforces distinct read and update field restrictions from the project mutation kernel', async () => {
    const original = { project_id: 'p1', client_id: 'c1', project_name: 'Visible', status: 'open',
      description: 'read-only-canary', budgeted_hours: 81374 };
    let stored = { ...original };
    state.projectBundleRules = [
      { id: 'read-rule', resource: 'project', action: 'read', redactedFields: ['fields.description'] },
      { id: 'update-rule', resource: 'project', action: 'update', templateKey: 'selected_clients',
        selectedClientIds: ['c1'], redactedFields: ['fields.budgeted_hours'] },
    ];
    state.projectRows = [original];
    state.getById.mockImplementation(async () => stored);
    state.getMaskedByIds.mockImplementation(async () => [stored]);
    state.updateProject.mockImplementation(async (_trx, _tenant, _id, patch) => {
      stored = { ...stored, ...patch };
      return stored;
    });

    expect(await getProject('p1')).toMatchObject({ budgeted_hours: 81374 });
    expect(await getProjectEditAccess('p1')).toEqual({ restrictedFields: ['description', 'budgeted_hours'] });
    await expect(updateProject('p1', { description: 'replace description' })).resolves.toHaveProperty(
      'actionError', expect.stringContaining('description'),
    );
    await expect(updateProject('p1', {
      description: 'replace description', budgeted_hours: 19283, status: 'in-progress',
    })).resolves.toHaveProperty('actionError', expect.stringContaining('description'));
    expect(stored).toEqual(original);
    expect(state.updateProject).not.toHaveBeenCalled();

    const response = await updateProject('p1', { status: 'in-progress' });
    expect(stored).toEqual({ ...original, status: 'in-progress' });
    expect(state.updateProject).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't1', 'p1', { status: 'in-progress' });
    expect(response).toMatchObject({ status: 'in-progress' });
    expect(JSON.stringify(response)).not.toMatch(/81374|19283|read-only-canary|replace description/);

    state.projectBundleRules[1].selectedClientIds = ['other-client'];
    expect(await getProjectEditAccess('p1')).toHaveProperty('permissionError');
    expect(await updateProject('p1', { status: 'closed' })).toHaveProperty('permissionError');
    expect(state.updateProject).toHaveBeenCalledTimes(1);
    expect(stored.status).toBe('in-progress');
  });

  it('preserves hidden project fields on status edits and rejects restricted placeholders', async () => {
    const original = { project_id: 'p1', project_name: 'Title canary', client_id: 'private-client',
      client_name: 'Client canary', description: 'Description canary', budgeted_hours: 43127,
      service_id: 'Service canary', status: 'open' };
    let stored = { ...original };
    state.projectRows = [original];
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [
      'fields.project_name', 'fields.description', 'fields.budgeted_hours', 'projects.service_id', 'clients.client_name',
    ] });
    state.getById.mockImplementation(async () => stored);
    state.getMaskedByIds.mockImplementation(async () => [stored]);
    state.updateProject.mockImplementation(async (_trx, _tenant, _id, patch) => {
      stored = { ...stored, ...patch };
      return stored;
    });
    expect(await updateProject('p1', {
      status: 'in-progress', project_name: 'Project', description: null, budgeted_hours: null, service_id: null, client_id: 'forged',
    })).toHaveProperty('actionError', expect.stringContaining('client_id'));
    expect(state.updateProject).not.toHaveBeenCalled();
    expect(stored).toEqual(original);
    const response = await updateProject('p1', { status: 'in-progress' });
    expect(state.updateProject.mock.calls[0]?.[3]).toEqual({ status: 'in-progress' });
    expect(stored).toEqual({ ...original, status: 'in-progress' });
    for (const result of [response, await getProjects(), await loadProjectListItemsByIds(['p1']), await getProject('p1')]) {
      expect(JSON.stringify(result)).not.toMatch(/canary|private-client|43127/i);
      expect(JSON.stringify(result)).toContain('in-progress');
    }
    state.projectDecisions.set('p1', { allowed: false, redactedFields: [] });
    state.updateProject.mockClear();
    expect(await updateProject('p1', { status: 'denied' })).toHaveProperty('actionError');
    expect(state.updateProject).not.toHaveBeenCalled();
    expect(stored.status).toBe('in-progress');
    state.projectDecisions.set('p1', { allowed: true, redactedFields: [] });
    expect(await updateProject('p1', { project_name: 'Unrestricted edit', description: 'Updated description' })).toMatchObject({
      project_name: 'Unrestricted edit', description: 'Updated description', client_id: 'private-client',
    });
  });

  it.each(['fields.phaseName', 'project_phases.phase_id', 'project_phases', '', 'denied'])(
    'applies the individual phase decision to collection reads for %s', async (restriction) => {
      const project = { project_id: 'p1', project_name: 'Project', client_id: 'c1' };
      state.projectRows = [project];
      state.getById.mockResolvedValue(project);
      state.getByIds.mockResolvedValue([project]);
      state.getMaskedByIds.mockResolvedValue([project]);
      state.projectDecisions.set('p1', { allowed: restriction !== 'denied', redactedFields: restriction && restriction !== 'denied' ? [restriction] : [] });

      const phase = restriction === 'denied' ? null : await getProjectPhase('phase1');
      const list = await getProjectsWithPhases();
      const tree = await getProjectTreeData('p1');
      if (restriction === 'denied') {
        await expect(getProjectPhase('phase1')).rejects.toThrow('Cannot read project');
        expect(list).toEqual([]);
        expect(tree).toEqual([]);
      } else if (!phase) {
        expect(list).toMatchObject([{ phases: [] }]);
        expect(tree).toEqual([]);
      } else {
        expect(JSON.stringify(list)).toContain('phase1');
        expect(JSON.stringify(tree)).toContain('phase1');
        expect(JSON.stringify(list).includes(JSON.stringify(phase?.phase_name ?? 'Phase'))).toBe(Boolean(phase.phase_name));
        expect(JSON.stringify(tree).includes(JSON.stringify(phase?.phase_name ?? 'Phase'))).toBe(Boolean(phase.phase_name));
      }
    },
  );

  it.each(['permission', 'scope', 'field', 'authorized', 'inactive'])(
    'projects and persists primary contacts under the %s decision', async (mode) => {
      const original = { primary_contact_id: 'contact-secret-id', primary_contact_name: 'Stored contact canary', industry: 'Old' };
      state.clientRows = [{ client_id: 'c1', properties: { ...original } }];
      state.clientDecisions.set('c1', { allowed: true, redactedFields: [] });
      state.contactRows = [
        { contact_name_id: 'contact-secret-id', full_name: 'Saved contact canary', client_id: 'c1', is_inactive: mode === 'inactive' },
        { contact_name_id: 'replacement-contact', full_name: 'Replacement name', client_id: 'c1' },
      ];
      if (mode === 'permission') state.permission.mockImplementation(async (_user, resource) => resource !== 'contact');
      if (mode === 'scope') state.contactScope = false;
      if (mode === 'field') state.contactDecision.mockResolvedValue({ allowed: true, redactedFields: ['fields.contacts.full_name'] });
      state.getQuickViewClient.mockImplementation(async () => state.clientRows[0]);
      state.updateQuickViewClient.mockImplementation(async (_id, patch) => {
        state.clientRows[0].properties = { ...state.clientRows[0].properties, ...patch.properties };
        return state.clientRows[0];
      });

      const before = await getProjectClientQuickView('c1');
      const beforeOptions = await getProjectClientQuickViewContacts('c1').catch((error: unknown) => error);
      await updateProjectClientQuickView('c1', { properties: { industry: 'Unrelated' } });
      expect(state.clientRows[0].properties).toEqual({ ...original, industry: 'Unrelated' });
      const response = await updateProjectClientQuickView('c1', {
        properties: { industry: 'Updated', primary_contact_id: 'replacement-contact', primary_contact_name: 'Forged label' },
      });
      const reopened = await getProjectClientQuickView('c1');
      const reopenedOptions = await getProjectClientQuickViewContacts('c1').catch((error: unknown) => error);
      expect(before?.properties?.primary_contact_name).toBeNull();
      expect(reopened?.properties?.primary_contact_id).toBeNull();
      if (mode === 'authorized' || mode === 'inactive') {
        if (mode === 'inactive') expect(beforeOptions).toEqual([expect.objectContaining({ contact_name_id: 'replacement-contact' })]);
        else expect(beforeOptions).toContainEqual(expect.objectContaining({
          contact_name_id: 'contact-secret-id', full_name: 'Saved contact canary', isDefault: true,
        }));
        expect(state.clientRows[0].properties).toMatchObject({
          industry: 'Updated', primary_contact_id: 'replacement-contact', primary_contact_name: 'Replacement name',
        });
        expect(reopenedOptions).toContainEqual(expect.objectContaining({
          contact_name_id: 'replacement-contact', full_name: 'Replacement name', isDefault: true,
        }));
        expect(JSON.stringify(response)).not.toContain('Forged label');
      } else {
        expect(response).toEqual({ actionError: 'Select an active contact you can access for this client.' });
        expect(state.updateQuickViewClient).toHaveBeenCalledTimes(1);
        expect(state.clientRows[0].properties).toEqual({ ...original, industry: 'Unrelated' });
        expect(JSON.stringify([before, response, reopened, beforeOptions, reopenedOptions]))
          .not.toMatch(/contact-secret-id|contact canary|replacement-contact|Forged label/);
      }
    },
  );

  it('enforces nested wildcards and the underlying phone extension throughout quick-view reads and writes', async () => {
    state.clientRows = [{
      client_id: 'c1', properties: { support: { public: 'Old', secret: 'JSON canary' } },
      location_phone_extension: 'Phone canary',
    }];
    state.locationRows = [{ client_id: 'c1', location_id: 'l1', phone_extension: 'Phone canary', location_name: 'Old' }];
    state.clientDecisions.set('c1', {
      allowed: true, redactedFields: ['fields.clients.properties.*.secret', 'fields.client_locations.phone_extension'],
    });
    state.getQuickViewClient.mockImplementation(async () => state.clientRows[0]);
    state.updateQuickViewClient.mockImplementation(async (_id, patch) => {
      state.clientRows[0].properties = { ...state.clientRows[0].properties, ...patch.properties };
      return state.clientRows[0];
    });
    state.updateQuickViewLocation.mockImplementation(async (_id, patch) =>
      Object.assign(state.locationRows[0], patch));
    const before = await getProjectClientQuickView('c1');
    await expect(updateProjectClientQuickView('c1', {
      properties: { support: { public: 'Updated', secret: 'Forged' } },
    })).resolves.toHaveProperty('actionError', expect.stringContaining('properties.support.secret'));
    expect(state.updateQuickViewClient).not.toHaveBeenCalled();
    const updated = await updateProjectClientQuickView('c1', {
      properties: { support: { public: 'Updated' } },
    });
    await expect(updateProjectClientLocationQuickView('c1', 'l1', {
      location_name: 'New', phone: '+12025550123 ext 999',
    })).resolves.toHaveProperty('actionError', expect.stringContaining('phone'));
    expect(state.updateQuickViewLocation).not.toHaveBeenCalled();
    await updateProjectClientLocationQuickView('c1', 'l1', { location_name: 'New' });
    expect(state.clientRows[0].properties.support).toEqual({ public: 'Updated', secret: 'JSON canary' });
    expect(state.updateQuickViewLocation).toHaveBeenCalledWith('l1', { location_name: 'New' });
    expect(state.locationRows[0]).toMatchObject({ location_name: 'New', phone_extension: 'Phone canary' });
    const locations = await getProjectClientLocationsQuickView('c1');
    expect(locations?.[0]).toMatchObject({ location_name: 'New', redactedFields: ['phone_extension'] });
    expect(JSON.stringify([before, updated, locations])).not.toMatch(/JSON canary|Phone canary|Forged/);
    expect(JSON.stringify(updated)).toContain('Updated');
  });

  describe.each([
    ['getProject', () => getProject('p1'), 'row'],
    ['getProjectMetadata', () => getProjectMetadata('p1'), 'metadata'],
    ['getProjectDetails', () => getProjectDetails('p1'), 'metadata'],
    ['getProjectsWithPhases', () => getProjectsWithPhases(), 'picker'],
    ['getProjectTreeData by ID', () => getProjectTreeData('p1'), 'tree'],
    ['getProjectTreeData all', () => getProjectTreeData(), 'tree'],
  ] as const)('%s redaction boundary', (_name, read, shape) => {
    it.each([
      ['wildcard', ['*'], true],
      ['prefixed client name', ['fields.client_name'], true],
      ['client identifier', ['client_id'], true],
      ['project identifier', ['project_id'], true],
      ['prefixed project name', ['fields.project_name'], true],
      ['sensitive description', ['description'], true],
      ['record denial', [], false],
      ['unrestricted record', [], true],
    ] as Array<[string, string[], boolean]>)('honors %s', async (_case, fields, allowed) => {
      const raw = {
        project_id: 'p1', project_name: 'Secret project', client_id: 'c1', client_name: 'Secret client',
        description: 'Secret description', assigned_to: null, is_inactive: false,
      };
      state.projectRows = [raw];
      state.projectDecisions.set('p1', { allowed, redactedFields: [...fields] });
      state.getById.mockResolvedValue(raw);
      state.getByIds.mockResolvedValue([raw]);
      // Model boundary double uses the production mask vocabulary; the action must select this
      // loader with the decision's fields rather than returning the raw identity/model record.
      state.getMaskedByIds.mockImplementation(async (_trx, _tenant, _ids, redactions) => {
        const mask = coManagedProjectFamilyMask(redactions, 'project');
        if (mask.dropRow) return [];
        const hidden = coManagedHiddenColumns(redactions, CO_MANAGED_PROJECT_COLUMNS);
        return [{ ...raw,
          project_name: mask.title ? mask.neutralTitle : raw.project_name,
          description: mask.body ? null : raw.description,
          client_id: hidden.has('client_id') ? null : raw.client_id,
          client_name: hidden.has('client_name') ? null : raw.client_name,
        }];
      });

      const result = await read();
      const omitted = !allowed || fields.includes('*') || fields.includes('project_id');
      if (omitted) {
        if (shape === 'metadata') expect(result).toHaveProperty('actionError', 'Project not found');
        else expect(result).toEqual(shape === 'row' ? null : []);
        expect(state.getPhases).not.toHaveBeenCalled();
      } else if (shape === 'row' || shape === 'metadata') {
        const project = shape === 'metadata' ? (result as any).project : result;
        expect(project).toHaveProperty('project_id', 'p1');
        for (const key of ['project_name', 'description', 'client_id', 'client_name'] as const) {
          const hidden = fields.includes(key) || fields.includes(`fields.${key}`)
            || ((key === 'client_id' || key === 'client_name') && fields.some(field => ['client_id', 'fields.client_name'].includes(field)));
          if (hidden) expect(project).not.toHaveProperty(key);
          else expect(project).toHaveProperty(key, raw[key]);
        }
      } else {
        expect(result).toMatchObject([shape === 'tree'
          ? { label: fields.includes('fields.project_name') ? '' : raw.project_name, value: 'p1' }
          : { project_name: fields.includes('fields.project_name') ? '' : raw.project_name, project_id: 'p1' }]);
      }
      if (shape === 'row' && allowed && fields.length && !fields.includes('*') && !fields.includes('project_id')) {
        expect(state.getMaskedByIds).toHaveBeenCalledWith(expect.anything(), 't1', ['p1'], [...fields]);
        expect(state.getByIds).not.toHaveBeenCalled();
      }
    });
  });

});
