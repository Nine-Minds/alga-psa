// The LLM context must not state a billing frequency the engine does not bill.
//
// `contracts.billing_frequency` is not what a contract bills on: the engine
// schedules per line, so a client-cadence line follows `clients.billing_cycle`
// and a contract-cadence line its own frequency, and the header column is never
// read. Quick add records the client's cycle there even when the preset it
// copies was explicitly resolved onto the contract's own quarterly schedule, so
// the old reader fed document assistance "Billing: monthly" for a contract the
// corrected screens show as quarterly. The fact is derived from the lines now,
// and omitted when they disagree.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any) => ({
    table: (name: string) => conn(name),
    tenantJoin: (query: unknown) => query,
  }),
}));

import { resolveDocumentEntityContext } from '@alga-psa/ee-stubs/services/documentAssistContextService';
// The stub cannot import the rule module (an @alga-psa/shared import there closes
// the ee-stubs -> shared project cycle), so it folds the cadence spellings
// itself. This test owns the agreement: every alias shared folds is driven
// through the reader below.
import { CADENCE_SPELLING_ALIASES } from '@shared/billingClients/clientCadenceFrequencyRule';

type ProfileRow = {
  billing_profile_id: string; is_default?: boolean; is_active: boolean; bills_separately?: boolean; billing_cycle: string | null;
};

type ContractLineRow = {
  billing_profile_id?: string;
  cadence_owner: string | null;
  billing_frequency: string | null;
  /** Absent means active, as the column's default does. */
  is_active?: boolean;
};

const buildKnex = (input: {
  /** The stored (and never billed) header value. */
  headerFrequency: string | null;
  ownerBillingCycle: string | null;
  lines: ContractLineRow[];
  profiles?: ProfileRow[];
  contractProfileId?: string;
}) => {
  const builder = (table: string) => {
    // A line the reader asks for by `is_active: true` is one the engine can
    // bill; the fake applies that filter so the derived fact is tested, not the
    // query text.
    let activeOnly = false;
    const rows = (): unknown[] => (table === 'document_associations'
      ? [{ entity_type: 'contract', entity_id: 'contract-1', created_at: '2026-01-01' }]
      : table === 'contract_lines'
        ? input.lines.filter((line) => !activeOnly || line.is_active !== false)
        : table === 'client_billing_profiles' ? input.profiles ?? [] : []);
    const self: any = {};
    for (const method of ['where', 'whereRaw', 'whereIn', 'whereNotNull', 'andWhere', 'orderBy', 'limit', 'select']) {
      self[method] = (...args: unknown[]) => {
        if (
          method === 'where'
          && typeof args[0] === 'object'
          && args[0] !== null
          && (args[0] as { is_active?: unknown }).is_active === true
        ) {
          activeOnly = true;
        }
        return self;
      };
    }
    // Both reads of `contracts as c` go through one builder: the contract row is
    // taken by `first()` after a select, the owning client's cycle by
    // `first({ client_id, billing_cycle })`.
    self.first = async (...args: unknown[]) => {
      if (table === 'contracts as c') {
        return args.length > 0
          ? { client_id: 'client-1', billing_cycle: input.ownerBillingCycle }
          : {
            contract_name: 'Acme managed services',
            contract_description: null,
            status: 'active',
            billing_frequency: input.headerFrequency,
          };
      }
      if (table === 'client_contracts') return { billing_profile_id: input.contractProfileId ?? null };
      if (table === 'client_contracts as cc') return { client_name: 'Acme', start_date: null, end_date: null };
      return null;
    };
    self.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(rows()).then(resolve, reject);
    return self;
  };
  return Object.assign(vi.fn((table: string) => builder(table)), { raw: (sql: string) => sql });
};

const contractContext = (input: Parameters<typeof buildKnex>[0]) =>
  resolveDocumentEntityContext(buildKnex(input) as never, 'document-1', 'tenant-1');

describe('document-assist contract billing fact', () => {
  it('states the contract-cadence frequency, not the monthly header quick add stored', async () => {
    const context = await contractContext({
      headerFrequency: 'monthly',
      ownerBillingCycle: 'monthly',
      lines: [{ cadence_owner: 'contract', billing_frequency: 'quarterly' }],
    });
    expect(context).toContain('Billing: quarterly');
    expect(context).not.toContain('Billing: monthly');
  });

  it("names the client's cycle for lines that follow the client's schedule", async () => {
    const context = await contractContext({
      headerFrequency: 'monthly',
      ownerBillingCycle: 'quarterly',
      lines: [{ cadence_owner: 'client', billing_frequency: 'monthly' }],
    });
    expect(context).toContain('Billing: quarterly');
  });

  it.each([
    ["the client's default profile", [{ billing_profile_id: 'd', is_default: true, is_active: true, billing_cycle: 'quarterly' }], undefined, 'quarterly'],
    ['a separately invoiced contract profile', [
      { billing_profile_id: 'd', is_default: true, is_active: true, billing_cycle: null },
      { billing_profile_id: 'p', is_active: true, bills_separately: true, billing_cycle: 'annually' },
    ], 'p', 'annually'],
    ['a contract profile on the default invoice, whose cycle does not count', [
      { billing_profile_id: 'd', is_default: true, is_active: true, billing_cycle: null },
      { billing_profile_id: 'p', is_active: true, bills_separately: false, billing_cycle: 'annually' },
    ], 'p', 'monthly'],
    ['a default profile holding text that is no cycle', [
      { billing_profile_id: 'd', is_default: true, is_active: true, billing_cycle: 'every other week' },
    ], undefined, 'monthly'],
  ] as Array<[string, ProfileRow[], string | undefined, string]>)(
    'names the cycle of %s for a monthly client', async (_label, profiles, contractProfileId, expected) => {
      const context = await contractContext({
        headerFrequency: 'monthly',
        ownerBillingCycle: 'monthly',
        lines: [{ cadence_owner: 'client', billing_frequency: 'monthly' }],
        profiles,
        contractProfileId,
      });
      expect(context).toContain(`Billing: ${expected}`);
    },
  );

  // A disabled line generates no service period and no invoice item, so it
  // describes no cadence: counting it would have the context call an
  // all-monthly contract "mixed" (and say nothing about its billing at all).
  it('ignores a disabled line that disagrees with the billing ones', async () => {
    const context = await contractContext({
      headerFrequency: 'monthly',
      ownerBillingCycle: 'monthly',
      lines: [
        { cadence_owner: 'client', billing_frequency: 'monthly' },
        { cadence_owner: 'contract', billing_frequency: 'quarterly', is_active: false },
      ],
    });
    expect(context).toContain('Billing: monthly');
  });

  it('treats an absent cadence owner as the client schedule', async () => {
    const context = await contractContext({
      headerFrequency: 'annually',
      ownerBillingCycle: 'monthly',
      lines: [{ cadence_owner: null, billing_frequency: null }],
    });
    expect(context).toContain('Billing: monthly');
  });

  // An alias the stub does not fold reads as two cadences for one contract, and
  // the context then says nothing about its billing at all.
  it.each(Object.entries(CADENCE_SPELLING_ALIASES))(
    'reads a %s line as %s, like the shared cadence table', async (alias, canonical) => {
      const context = await contractContext({
        headerFrequency: 'monthly',
        ownerBillingCycle: canonical,
        lines: [
          { cadence_owner: 'contract', billing_frequency: alias },
          { cadence_owner: 'client', billing_frequency: null },
        ],
      });
      expect(context).toContain(`Billing: ${canonical}`);
    },
  );

  it.each([
    ['mixed schedules', 'monthly', [
      { cadence_owner: 'client', billing_frequency: 'monthly' },
      { cadence_owner: 'contract', billing_frequency: 'annually' },
    ]],
    ['no lines to derive from', 'monthly', []],
    ['client-cadence lines with no known cycle', null, [{ cadence_owner: 'client', billing_frequency: 'monthly' }]],
  ] as Array<[string, string | null, ContractLineRow[]]>)(
    'says nothing about billing with %s', async (_label, ownerBillingCycle, lines) => {
      const context = await contractContext({ headerFrequency: 'monthly', ownerBillingCycle, lines });
      expect(context).toContain('Acme managed services');
      expect(context).not.toContain('Billing:');
    },
  );
});
