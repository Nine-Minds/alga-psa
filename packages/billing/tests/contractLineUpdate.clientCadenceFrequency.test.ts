import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The UI action path (`saveContractLineEdit` → `updateContractLineInTransaction`).
 *
 * The line editor sends `cadence_owner` on every save, so repeating the stored
 * values of a legacy mismatched line must save and must leave the stored
 * frequency byte-identical. The refusal fires only on a value the request
 * actually changes.
 */

/** A legacy mismatch: a quarterly line on a client that bills monthly. */
const STORED_LINE = {
  contract_line_id: 'line-1',
  contract_id: 'contract-1',
  contract_line_name: 'Quarterly line',
  contract_line_type: 'Fixed',
  cadence_owner: 'client' as const,
  billing_timing: 'arrears' as const,
  billing_frequency: 'quarterly',
  start_date: null,
  end_date: null,
};

let storedLine: Record<string, unknown> = { ...STORED_LINE };
let clientBillingCycle: string | null = 'monthly';
const contractLineUpdate = vi.fn();

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('../src/models/contractLine', () => ({
  default: {
    findById: vi.fn(async () => ({ ...storedLine })),
    update: (...args: any[]) => contractLineUpdate(...args),
  },
}));

vi.mock('../src/lib/billing/contractLineWindow', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  validateContractLineWindow: vi.fn(async () => null),
}));

const trx: any = (table: string) => {
  if (table === 'contract_template_lines') {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.first = vi.fn(async () => undefined);
    return builder;
  }
  if (table === 'contract_lines') {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.forUpdate = vi.fn(() => builder);
    builder.select = vi.fn(() => builder);
    builder.first = vi.fn(async () => ({ ...storedLine }));
    return builder;
  }
  if (table === 'recurring_service_periods') {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.select = vi.fn(() => builder);
    builder.forUpdate = vi.fn(() => builder);
    builder.then = (resolve: any) => resolve([]);
    return builder;
  }
  if (table === 'contract_lines as cl') {
    // The system-managed-default guard; this fixture is an ordinary contract.
    const builder: any = {};
    builder.andWhere = vi.fn(() => builder);
    builder.first = vi.fn(async () => ({ is_system_managed_default: false }));
    return builder;
  }
  if (table === 'contracts as ct') {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.first = vi.fn(async () => (clientBillingCycle ? { billing_cycle: clientBillingCycle } : undefined));
    return builder;
  }
  // Everything else this path reads (protected-period claims, invoice charge
  // details, assignment windows) is empty for this fixture: a plain, unbilled
  // line whose only interesting property is its frequency.
  const empty: any = new Proxy(
    {
      then: (resolve: any) => resolve([]),
      first: async () => undefined,
      pluck: async () => [],
    },
    {
      get(target, prop) {
        if (prop in target) return (target as any)[prop];
        return () => empty;
      },
    },
  );
  return empty;
};
trx.fn = { now: () => 'now' };

async function update(patch: Record<string, unknown>) {
  const { updateContractLineInTransaction } = await import('../src/lib/billing/contractLineUpdate');
  return updateContractLineInTransaction(trx, 'tenant-1', 'line-1', patch as any);
}

describe('updateContractLineInTransaction: client-cadence billing frequency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedLine = { ...STORED_LINE };
    clientBillingCycle = 'monthly';
    contractLineUpdate.mockImplementation(async (_trx: unknown, _id: string, data: Record<string, unknown>) => ({
      ...storedLine,
      ...data,
    }));
  });

  it("the editor's real payload (stored cadence owner repeated) saves a rename unchanged", async () => {
    await update({ contract_line_name: 'Renamed line', cadence_owner: 'client', billing_timing: 'arrears' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.contract_line_name).toBe('Renamed line');
    expect(written).not.toHaveProperty('billing_frequency');
  });

  it('keeps a stored alias byte-identical through the editor payload', async () => {
    storedLine = { ...STORED_LINE, billing_frequency: 'semi_annually' };
    await update({ contract_line_name: 'Renamed', cadence_owner: 'client', billing_timing: 'arrears' });
    expect(contractLineUpdate.mock.calls[0][2]).not.toHaveProperty('billing_frequency');
  });

  it('a re-rate of a legacy mismatched line leaves its frequency alone', async () => {
    await update({ custom_rate: 123400, cadence_owner: 'client' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.custom_rate).toBe(123400);
    expect(written).not.toHaveProperty('billing_frequency');
  });

  it('setting a new divergent frequency is refused and writes nothing', async () => {
    await expect(update({ cadence_owner: 'client', billing_frequency: 'annually' })).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
    });
    expect(contractLineUpdate).not.toHaveBeenCalled();
  });

  it("resolving the line to the client's cycle is written", async () => {
    await update({ cadence_owner: 'client', billing_frequency: 'monthly' });

    expect(contractLineUpdate.mock.calls[0][2].billing_frequency).toBe('monthly');
  });

  it('a contract-cadence line keeps its authored frequency', async () => {
    storedLine = { ...STORED_LINE, cadence_owner: 'contract' };

    await update({ cadence_owner: 'contract', billing_frequency: 'quarterly' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('contract');
    expect(written).not.toHaveProperty('billing_frequency');
  });

  // The notice on the client-cadence line tells the reader to switch the line
  // to the contract's own schedule and choose the frequency there, so that
  // switch plus a frequency has to be writable in one save.
  it("switching a line to the contract's own schedule stores the frequency chosen with it", async () => {
    // Stored is the legacy quarterly-on-monthly mismatch; the reader switches
    // the line to the contract's schedule and picks annually there.
    await update({ cadence_owner: 'contract', billing_frequency: 'annually' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('contract');
    expect(written.billing_frequency).toBe('annually');
  });

  it("switching a divergent line onto the client's schedule stores the cycle it bills on", async () => {
    storedLine = { ...STORED_LINE, cadence_owner: 'contract' };

    await update({ cadence_owner: 'client', billing_frequency: 'monthly' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('client');
    expect(written.billing_frequency).toBe('monthly');
  });

  it('with no owning client there is no rule to apply', async () => {
    clientBillingCycle = null;

    await update({ cadence_owner: 'client', billing_frequency: 'annually' });

    expect(contractLineUpdate.mock.calls[0][2].billing_frequency).toBe('annually');
  });
});
