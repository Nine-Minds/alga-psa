import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/telephony/call-recordings/[artifactId]/route';

const state = vi.hoisted(() => ({
  session: vi.fn(), access: vi.fn(), download: vi.fn(), permission: vi.fn(),
}));
vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: async () => null }));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/auth', () => ({ getCurrentUserWithRevocationCheck: state.session }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: state.permission }));
vi.mock('@alga-psa/db', () => ({
  runWithTenant: (tenant: string, run: any) => { expect(tenant).toBe('tenant'); return run(); },
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (_db: unknown, run: any) => run({}),
}));
vi.mock('@alga-psa/clients/lib/callArtifactAccess', () => ({ readableCallArtifacts: state.access }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { downloadFile: state.download } }));

const get = () => GET({} as any, { params: Promise.resolve({ artifactId: 'audio' }) });
beforeEach(() => {
  vi.clearAllMocks();
  state.session.mockResolvedValue({ user_type: 'internal', tenant: 'tenant' });
  state.permission.mockResolvedValue(true);
  state.access.mockResolvedValue([]);
});

it('rejects anonymous, portal, unauthorized and out-of-scope downloads before storage', async () => {
  state.session.mockResolvedValueOnce(null).mockResolvedValueOnce({ user_type: 'client', tenant: 'tenant' });
  state.permission.mockResolvedValueOnce(false);
  for (const status of [401, 401, 403, 404]) expect((await get()).status).toBe(status);
  expect(state.download).not.toHaveBeenCalled();
});

it('returns only the file admitted by the interaction and document checks', async () => {
  state.access.mockResolvedValue([{ file_id: 'file' }]);
  state.download.mockResolvedValue({ buffer: Buffer.from('RIFF'), metadata: { original_name: 'audio.wav', mime_type: 'audio/wav', size: 4 } });
  const result = await get();
  expect(state.access).toHaveBeenCalledWith({}, 'tenant', expect.objectContaining({ user_type: 'internal' }), { artifactId: 'audio' });
  expect(result.headers.get('cache-control')).toBe('private, no-store');
  expect(await result.text()).toBe('RIFF');
});
