import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  authorize: vi.fn(),
  move: vi.fn(),
  update: vi.fn(),
  executeClientMerge: vi.fn(),
  authorizeResource: vi.fn(async () => ({ allowed: false })),
  missingMapping: false,
  mappingId: '11111111-1111-4111-8111-111111111111',
  oldClientId: '22222222-2222-4222-8222-222222222222',
  newClientId: '33333333-3333-4333-8333-333333333333',
}));

vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => undefined,
  withAuth: (handler: (...args: any[]) => unknown) => (...args: unknown[]) =>
    handler({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'fixture-tenant' }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async () => true,
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: vi.fn() }));
vi.mock('@alga-psa/authorization/assetReadAuthorization', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/authorization/assetReadAuthorization')),
  createAssetReadContext: async () => ({ subject: {}, authorizationKernel: { authorizeResource: fixture.authorizeResource } }),
}));
// The web merge asks for client scope before the RMM question; both clients pass here so the RMM denial is what stops it.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async () => true }),
}));
vi.mock('@alga-psa/clients/lib/clientMergeEngine', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/clients/lib/clientMergeEngine')),
  executeClientMerge: fixture.executeClientMerge,
}));
vi.mock('@alga-psa/integrations/lib/rmm/mappingAuthorization', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/integrations/lib/rmm/mappingAuthorization')),
  authorizeRmmMappingUpdate: fixture.authorize,
}));
vi.mock('@alga-psa/shared/rmm/moveRmmOrganizationAssets', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/shared/rmm/moveRmmOrganizationAssets')),
  moveRmmOrganizationAssets: fixture.move,
}));

const db = vi.hoisted(() => ({
  knex: { fn: { now: () => new Date() } },
  createTenantKnex: async () => ({ knex: { fn: { now: () => new Date() } } }),
  tenantDb: () => ({
    table: (name: string) => {
      const builder = {
        where: () => builder,
        forUpdate: () => builder,
        whereNotNull: () => builder,
        select: async () => [{ integration_id: 'integration-1' }],
        first: async () => name === 'rmm_organization_mappings' && fixture.missingMapping
          ? undefined
          : name === 'clients'
          ? { client_id: fixture.newClientId }
          : { mapping_id: fixture.mappingId, integration_id: 'integration-1', client_id: fixture.oldClientId, external_organization_id: 'org-1' },
        update: fixture.update,
      };
      return builder;
    },
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('@alga-psa/db')),
  createTenantKnex: db.createTenantKnex,
  tenantDb: db.tenantDb,
  withTransaction: async (_knex: unknown, fn: (trx: unknown) => unknown) => fn(db.knex),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: db.createTenantKnex }));
vi.mock('server/src/lib/db', () => ({ createTenantKnex: db.createTenantKnex }));

import { RmmOrganizationMappingNotFoundError } from '@alga-psa/integrations/lib/rmm/mappingAuthorization';
import { mergeClientIntoParent } from '../../../../../../packages/clients/src/actions/clientMergeActions';
import { updateTacticalRmmOrganizationMapping } from '@alga-psa/integrations/actions/integrations/tacticalRmmActions';
import { updateAction1Mapping } from '../../../lib/actions/integrations/action1Actions';
import { updateDattoRmmSiteMapping } from '../../../lib/actions/integrations/dattoRmmActions';
import { updateHuntressOrganizationMapping } from '../../../lib/actions/integrations/huntressActions';
import { updateLevelIoOrganizationMapping } from '../../../lib/actions/integrations/levelIoActions';
import { updateNinjaOneOrganizationMapping } from '../../../lib/actions/integrations/ninjaoneActions';
import { updateTaniumOrganizationMapping } from '../../../lib/actions/integrations/taniumActions';
import { updateXcitiumMapping } from '../../../lib/actions/integrations/xcitiumActions';

const { mappingId, newClientId } = fixture;
const byId = { mappingId, clientId: newClientId };
const mappingActions = [
  ['action1', 'ee/server/src/lib/actions/integrations/action1Actions.ts', () => updateAction1Mapping({ ...byId, assignByUser: false })],
  ['datto', 'ee/server/src/lib/actions/integrations/dattoRmmActions.ts', () => updateDattoRmmSiteMapping(mappingId, { clientId: newClientId })],
  ['huntress', 'ee/server/src/lib/actions/integrations/huntressActions.ts', () => updateHuntressOrganizationMapping(mappingId, { client_id: newClientId })],
  ['levelio', 'ee/server/src/lib/actions/integrations/levelIoActions.ts', () => updateLevelIoOrganizationMapping(byId)],
  ['ninjaone', 'ee/server/src/lib/actions/integrations/ninjaoneActions.ts', () => updateNinjaOneOrganizationMapping(mappingId, { company_id: newClientId })],
  ['tacticalrmm', 'packages/integrations/src/actions/integrations/tacticalRmmActions.ts', () => updateTacticalRmmOrganizationMapping(byId)],
  ['tanium', 'ee/server/src/lib/actions/integrations/taniumActions.ts', () => updateTaniumOrganizationMapping(byId)],
  ['xcitium', 'ee/server/src/lib/actions/integrations/xcitiumActions.ts', () => updateXcitiumMapping({ ...byId, assignByOwner: false })],
] as const;

describe('T005 organization move admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.missingMapping = false;
    fixture.authorize.mockRejectedValue(new RmmOrganizationMappingNotFoundError());
  });

  it.each(mappingActions)('denies %s before updating a mapping or moving its assets', async (provider, _path, invoke) => {
    // Returned, not thrown: the settings screens render this message.
    const denied = await invoke();
    expect(denied).toEqual({ success: false, error: 'Mapping not found' });
    expect(fixture.authorize).toHaveBeenCalledOnce();
    expect(fixture.authorize).toHaveBeenCalledWith(
      db.knex,
      'fixture-tenant',
      expect.objectContaining({ user_id: 'user-1' }),
      expect.objectContaining({ provider, nextClientId: newClientId }),
    );
    fixture.missingMapping = true;
    expect(await invoke()).toEqual(denied);
    expect(fixture.authorize).toHaveBeenCalledOnce();
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.move).not.toHaveBeenCalled();
  });

  it('denies a scoped bulk client merge before executing its separate RMM write path', async () => {
    await mergeClientIntoParent({
      sourceClientId: fixture.oldClientId,
      targetClientId: fixture.newClientId,
    } as Parameters<typeof mergeClientIntoParent>[0]);
    expect(fixture.authorizeResource).toHaveBeenCalledWith(expect.objectContaining({ record: { clientId: null } }));
    expect(fixture.executeClientMerge).not.toHaveBeenCalled();
  });

  it('requires an entry in the inventory for every direct production move caller', () => {
    const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
    const expected = [
      ...mappingActions.map(([, path]) => path),
      'ee/server/src/lib/integrations/datto/siteClientProvisioning.ts',
    ].sort();
    const paths = execFileSync('git', ['ls-files', '-z', '--', 'ee', 'packages', 'server', 'shared'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      .split('\0')
      .filter((path) => path.endsWith('.ts') && !/(?:__tests__|\/test\/|\.test\.ts$)/.test(path));
    const callers = paths.flatMap((path) => {
      const source = readFileSync(new URL(path, new URL('../../../../../../', import.meta.url)), 'utf8');
      return Array.from(source.matchAll(/(?<!function )\bmoveRmmOrganizationAssets\s*\(/g), () => path);
    });
    expect(callers.sort()).toEqual(expected);
  });
});
