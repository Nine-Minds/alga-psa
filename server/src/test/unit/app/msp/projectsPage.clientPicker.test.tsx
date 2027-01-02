import { describe, expect, it, vi } from 'vitest';
import ProjectsPage from '../../../../app/msp/projects/page';

const actions = vi.hoisted(() => ({
  getProjects: vi.fn(),
  loadInitialListView: vi.fn(async () => ({ collection: { views: [] }, view: null, invalidView: false })),
  getAllClientsForProjects: vi.fn(async () => []),
  getProjectTableClients: vi.fn(async () => []),
}));

vi.mock('@alga-psa/list-views/lib/loadInitialListView', () => ({ loadInitialListView: actions.loadInitialListView }));
vi.mock('@alga-psa/projects/components/Projects', () => ({ default: () => null }));
vi.mock('@alga-psa/projects/actions/projectActions', () => actions);
vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: async () => [], findAllTagsByType: async () => [], isTagActionError: () => false,
}));
vi.mock('@/lib/serverProductRouteGuard', () => ({ enforceServerProductRoute: async () => null }));
vi.mock('@/lib/productAccess', () => ({ getCurrentProductPrincipal: async () => ({ surfaceKind: 'msp' }) }));
vi.mock('@/components/co-managed/CoManagedProjectTaskQueueLink', () => ({ default: () => null }));
vi.mock('@enterprise/lib/actions/smartSearchActions', () => ({ getSmartSearchAvailability: async () => false }));

describe('Projects page client picker loading', () => {
  it('defers all client loading and keeps the saved filter in the URL state', async () => {
    actions.getProjects.mockResolvedValue([
      { project_id: 'p1', client_id: 'visible-client', client_name: 'Visible' },
      { project_id: 'p2', client_id: 'visible-client', client_name: 'Visible' },
      { project_id: 'p3', client_id: 'hidden-name-client', client_name: null },
      { project_id: 'p4', client_id: null, client_name: 'Hidden identity' },
    ]);

    const page = await ProjectsPage({ searchParams: Promise.resolve({ clientId: 'saved-client-outside-first-page' }) });
    expect(actions.getAllClientsForProjects).not.toHaveBeenCalled();
    expect(actions.getProjectTableClients).not.toHaveBeenCalled();
    const projects = page;
    expect(actions.loadInitialListView).toHaveBeenCalledWith('projects', undefined, false);
    expect(projects.props.initialProjects).toEqual(await actions.getProjects.mock.results[0].value);
    expect(projects.props).not.toHaveProperty('clients');
    expect(projects.props).not.toHaveProperty('projectClientMetadata');
  });
});
