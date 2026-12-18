import { beforeAll, expect, it, vi } from 'vitest';
import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { registerClientActions } from '../businessOperations/clients';
import { registerContactActions } from '../businessOperations/contacts';
import { writeRunAudit } from '../businessOperations/shared';

const forShare = vi.hoisted(() => vi.fn().mockReturnThis());
const table = vi.hoisted(() => vi.fn((name: string) => ({
  where: vi.fn().mockReturnThis(),
  forShare,
  first: async () => name === 'clients' ? { client_id: 'client' } : undefined,
})));

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  tenantDb: () => ({ table }),
}));
vi.mock('../../../../models/contactModel', () => ({
  ContactModel: { getContactById: async () => ({ client_id: 'client' }) },
}));
vi.mock('../businessOperations/shared', async importOriginal => ({
  ...await importOriginal<typeof import('../businessOperations/shared')>(),
  withTenantTransaction: (_ctx: unknown, run: (tx: unknown) => Promise<unknown>) => run({ tenantId: 'tenant', trx: {} }),
  requirePermission: vi.fn(),
  writeRunAudit: vi.fn(),
}));

beforeAll(() => {
  registerClientActions();
  registerContactActions();
});

it.each([
  ['clients.add_interaction', 'type_id'],
  ['contacts.add_interaction', 'interaction_type_id'],
])('%s rejects an unknown interaction type before writing or auditing', async (id, field) => {
  table.mockClear();
  forShare.mockClear();
  const action = getActionRegistryV2().get(id, 1)!;
  const input = { client_id: 'client', contact_id: id.startsWith('contacts') ? 'contact' : undefined, [field]: 'unknown' };
  await expect(action.handler(input, {} as any)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR', details: { [field]: 'unknown' },
  });
  expect(table).toHaveBeenCalledWith('system_interaction_types');
  expect(table).toHaveBeenCalledWith('interaction_types');
  expect(forShare).toHaveBeenCalledOnce();
  expect(table).not.toHaveBeenCalledWith('interactions');
  expect(writeRunAudit).not.toHaveBeenCalled();
});
