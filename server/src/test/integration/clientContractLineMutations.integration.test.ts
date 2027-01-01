/**
 * The screen-side contract line mutations against the real schema (alga-2026-0003741).
 * All three used to bind the composite `contract-<assignment>-<line>` id to a uuid column
 * and fail on every call; mocked query builders could not notice.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createContractLineFixture, dayFromToday, type ContractLineFixture } from '../../../test-utils/contractLineFixtures';

let db: Knex;
let fx: ContractLineFixture;

const access = vi.hoisted(() => ({ denied: new Set<string>(), hiddenClientIds: new Set<string>() }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: db, tenant: fx.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'user-1', tenant: fx.tenant, user_type: 'internal' }, { tenant: fx.tenant }, ...args),
  hasPermission: async (_user: unknown, resource: string, action: string) => !access.denied.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    permits: async (_resource: string, clientId: string) => !access.hiddenClientIds.has(clientId),
  }),
}));

import {
  editClientContractLine,
  removeClientContractLine,
  updateClientContractLine,
} from '@alga-psa/clients/actions/clientContractLineActions';

async function clientLine(overrides: Record<string, unknown> = {}) {
  const clientId = await fx.client();
  const { contractId, clientContractId } = await fx.contract(clientId);
  const lineId = await fx.line(contractId, overrides);
  return { clientId, contractId, lineId, id: `contract-${clientContractId}-${lineId}` };
}

const nameOf = async (lineId: string) =>
  (await fx.table('contract_lines').where({ contract_line_id: lineId }).first('contract_line_name')).contract_line_name;

describe('client contract line mutations', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
  }, 180_000);

  beforeEach(async () => {
    access.denied.clear();
    access.hiddenClientIds.clear();
    fx = await createContractLineFixture(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  describe('removeClientContractLine', () => {
    it('deactivates a line that was never invoiced', async () => {
      const { id, lineId } = await clientLine();
      await fx.table('contract_lines').where({ contract_line_id: lineId }).update({ updated_at: '2026-01-01' });
      expect(await removeClientContractLine(id)).toBeUndefined();
      expect(await fx.isActive(lineId)).toBe(false);
      // Prepaid reports read this as the date the line stopped earning its allowance.
      const { updated_at } = await fx.table('contract_lines').where({ contract_line_id: lineId }).first('updated_at');
      expect(updated_at.toISOString().slice(0, 10)).toBe(dayFromToday(0));
    });

    it('refuses a line invoiced ahead', async () => {
      const { id, lineId, clientId } = await clientLine();
      const end = dayFromToday(10);
      await fx.invoice(clientId, lineId, { start: dayFromToday(-20), end });
      expect(await removeClientContractLine(id)).toEqual({
        actionError: `Cannot deactivate contract line assignment before ${end} as it has been invoiced through that date.`,
      });
      expect(await fx.isActive(lineId)).toBe(true);
    });

    it('is not blocked by another line of the contract invoiced ahead', async () => {
      const { id, lineId, clientId, contractId } = await clientLine();
      await fx.invoice(clientId, await fx.line(contractId), { start: dayFromToday(-20), end: dayFromToday(10) });
      expect(await removeClientContractLine(id)).toBeUndefined();
      expect(await fx.isActive(lineId)).toBe(false);
    });

    it('refuses a line whose own bucket usage is running', async () => {
      const { id, lineId, clientId } = await clientLine();
      const end = dayFromToday(10);
      await fx.bucketUsage(clientId, lineId, { start: dayFromToday(-20), end });
      expect(await removeClientContractLine(id)).toEqual({ actionError: expect.stringContaining(end) });
      expect(await fx.isActive(lineId)).toBe(true);
    });

    it('refuses a line shared by several active assignments', async () => {
      const { id, lineId, clientId, contractId } = await clientLine();
      await fx.assign(contractId, clientId);
      expect(await removeClientContractLine(id)).toMatchObject({
        actionError: expect.stringContaining('shared by multiple active assignments'),
      });
      expect(await fx.isActive(lineId)).toBe(true);
    });

    it('refuses an id that pairs the line with an assignment of another contract', async () => {
      const [first, second] = [await clientLine(), await clientLine()];
      const mixed = `${first.id.slice(0, 'contract-'.length + 36)}-${second.lineId}`;
      expect(await removeClientContractLine(mixed)).toEqual({ actionError: expect.stringContaining('not associated') });
      expect(await fx.isActive(second.lineId)).toBe(true);
    });
  });

  it.each([
    ['removeClientContractLine', 'billing:delete', (id: string) => removeClientContractLine(id)],
    ['updateClientContractLine', 'billing:update', (id: string) => updateClientContractLine(id, { is_active: false })],
    ['editClientContractLine', 'billing:update', (id: string) => editClientContractLine(id, { is_active: false })],
  ])('%s refuses without %s and outside the client scope', async (_name, permission, mutate) => {
    const { id, lineId, clientId } = await clientLine();

    access.denied.add(permission);
    expect(await mutate(id)).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    access.denied.clear();
    access.hiddenClientIds.add(clientId);
    expect(await mutate(id)).toMatchObject({ permissionError: expect.stringContaining('client scope') });

    expect(await fx.isActive(lineId)).toBe(true);
  });

  it.each([
    ['updateClientContractLine', updateClientContractLine],
    ['editClientContractLine', editClientContractLine],
  ])('%s writes the change and still guards invoiced periods', async (_name, mutate) => {
    const { id, lineId, clientId } = await clientLine();
    expect(await mutate(id, { contract_line_name: 'Renamed' } as any)).toBeUndefined();
    expect(await nameOf(lineId)).toBe('Renamed');

    const end = dayFromToday(10);
    await fx.invoice(clientId, lineId, { start: dayFromToday(-20), end });
    expect(await mutate(id, { is_active: false })).toEqual({ actionError: expect.stringContaining(end) });
    expect(await fx.isActive(lineId)).toBe(true);
  });

  it.each([
    ['updateClientContractLine', updateClientContractLine],
    ['editClientContractLine', editClientContractLine],
  ])('%s does not switch off a line whose own bucket usage is running', async (_name, mutate) => {
    const { id, lineId, clientId } = await clientLine();
    const end = dayFromToday(10);
    await fx.bucketUsage(clientId, lineId, { start: dayFromToday(-20), end });
    expect(await mutate(id, { is_active: false })).toEqual({ actionError: expect.stringContaining(end) });
    expect(await fx.isActive(lineId)).toBe(true);
  });
});
