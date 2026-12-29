import type { Knex } from 'knex';
// Subpath import, not the package barrel: the barrel re-exports the Knex
// turbopack shim (`import.meta.url`-based CJS patch), which blows up with
// "exports is not defined in ES module scope" under loaders that don't
// transpile that file as CommonJS (e.g. Playwright's TS loader).
import { tenantDb } from '@alga-psa/db/tenantDb';

/**
 * The one place a client's default billing profile gets provisioned.
 *
 * Every client must have exactly one default billing profile: it is step 5 of
 * the charge-attribution chain and the reason the chain always terminates. The
 * S1 migration backfills one for every client that existed at migration time;
 * this covers every client created since.
 *
 * It lives in `shared/` rather than in the billing package because the callers
 * that need it are on the *client* side — the client actions, the public API
 * client service, CSV import, onboarding — and none of them should take a
 * dependency on the billing engine to satisfy a billing invariant.
 *
 * Provisioning is idempotent and race-safe: the partial unique index on
 * `(tenant, client_id) WHERE is_default` settles concurrent attempts, and the
 * loser reads the winner's row rather than creating a second default.
 */

export const CLIENT_BILLING_PROFILES_TABLE = 'client_billing_profiles';

export interface ClientBillingProfileRow {
  billing_profile_id: string;
  client_id: string;
  name: string;
  is_default: boolean;
  is_active: boolean;
  is_system_managed_default: boolean;
}

/**
 * A client's billing profiles, default first.
 *
 * This is the single source of truth for the invisibility rule (decision D6):
 * a client with exactly one profile is **not segmented**, and no profile
 * picker, column, tab, or report is offered for it. Provisioning the default on
 * read means the list is never empty for a client that exists, so callers can
 * treat `length === 1` as "not segmented" without a separate empty case.
 */
export async function listClientBillingProfiles(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options?: { includeInactive?: boolean },
): Promise<ClientBillingProfileRow[]> {
  await ensureClientDefaultBillingProfile(knex, tenant, clientId);
  const query = tenantDb(knex, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ client_id: clientId });
  if (!options?.includeInactive) {
    query.where({ is_active: true });
  }
  return (await query
    .orderBy('is_default', 'desc')
    .orderBy('name', 'asc')
    .select(
      'billing_profile_id',
      'client_id',
      'name',
      'is_default',
      'is_active',
      'is_system_managed_default',
    )) as ClientBillingProfileRow[];
}

async function readDefaultProfileId(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<string | undefined> {
  const row = await tenantDb(knex, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ client_id: clientId, is_default: true })
    .select('billing_profile_id')
    .first();
  return row?.billing_profile_id as string | undefined;
}

export async function ensureClientDefaultBillingProfile(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options?: { clientName?: string | null },
): Promise<string> {
  const existing = await readDefaultProfileId(knex, tenant, clientId);
  if (existing) return existing;

  const db = tenantDb(knex, tenant);
  let name = options?.clientName ?? null;
  if (!name) {
    const client = await db
      .table('clients')
      .where({ client_id: clientId })
      .select('client_name')
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${tenant}.`);
    }
    name = client.client_name as string;
  }

  try {
    const [inserted] = await db.table(CLIENT_BILLING_PROFILES_TABLE).insert(
      {
        tenant,
        client_id: clientId,
        name,
        is_default: true,
        // Marks the profile as one the system created rather than one a user
        // authored, exactly as the system-managed default contract does.
        is_system_managed_default: true,
        is_active: true,
      },
      ['billing_profile_id'],
    );
    if (inserted?.billing_profile_id) {
      return inserted.billing_profile_id as string;
    }
  } catch (error) {
    const raced = await readDefaultProfileId(knex, tenant, clientId);
    if (raced) return raced;
    throw error;
  }

  const settled = await readDefaultProfileId(knex, tenant, clientId);
  if (!settled) {
    throw new Error(
      `Client ${clientId} has no default billing profile in tenant ${tenant} and one could not be provisioned.`,
    );
  }
  return settled;
}

/**
 * Adds a non-default billing profile inside the caller's transaction. The caller
 * owns permissions and input checks.
 */
export async function createClientBillingProfileRecord(
  trx: Knex.Transaction,
  tenant: string,
  input: { clientId: string; name: string; userId?: string },
): Promise<ClientBillingProfileRow> {
  // The first profile a client holds must be the default, or the database
  // guard rejects the commit.
  await ensureClientDefaultBillingProfile(trx, tenant, input.clientId);

  const [created] = await tenantDb(trx, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .insert(
      {
        tenant,
        client_id: input.clientId,
        name: input.name,
        is_default: false,
        is_system_managed_default: false,
        is_active: true,
        created_by: input.userId,
        updated_by: input.userId,
      },
      ['billing_profile_id', 'client_id', 'name', 'is_default', 'is_active', 'is_system_managed_default'],
    );
  return created as ClientBillingProfileRow;
}
