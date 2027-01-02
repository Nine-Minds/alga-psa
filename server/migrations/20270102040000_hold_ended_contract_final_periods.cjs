'use strict';

/**
 * Holds the final arrears periods of contracts that had already ended.
 *
 * Billing starts loading an ended contract's line for its last arrears period in
 * the same release. Periods already due when this runs must not be invoiced by
 * that change, so they are marked `skipped` (not a due state, and preserved by
 * every schedule rebuild) for a person to release or leave unbilled.
 *
 * The install cutoff is recorded, not hard-coded, because installs upgrade at
 * different times: `client_contracts.arrears_hold_through` is set to today on
 * every assignment that has already ended, and on no other. A repair, sync or
 * reactivation that creates or revives a row later applies the same rule
 * (shared/billingClients/endedContractHold). A contract that ends after install,
 * even with a backdated end date, has no cutoff and bills normally.
 *
 * Held: arrears periods, not invoiced, whose invoice window had started by the
 * cutoff, and whose contract assignment ended before that window with no other
 * assignment of the contract to the client reaching it. Contracts switched off by
 * hand are held too, so that switching one on again does not invoice them.
 *
 * Idempotent: the cutoff is recorded only when the column is added (atomically
 * with it), a held row no longer matches, and a released one is excluded.
 * Citus: tenants are enumerated first; each is updated in its own transaction
 * with `tenant` on every relation, under the tenant's billing lock.
 */

const HELD = 'ended_contract_period_held';
const RELEASED = 'ended_contract_period_released';

exports.config = { transaction: false };

const holdable = (tenantParam) => ({
  sql: `
    rsp.due_position = 'arrears'
    and rsp.lifecycle_state in ('generated', 'edited', 'locked')
    and rsp.invoice_id is null
    and rsp.invoice_charge_detail_id is null
    and rsp.reason_code is distinct from ?
    and exists (
      select 1
      from contract_lines cl
      join client_contracts cc on cc.tenant = cl.tenant and cc.contract_id = cl.contract_id
      where cl.tenant = ${tenantParam ? '?' : 'rsp.tenant'}
        and cl.tenant = rsp.tenant
        and cl.contract_line_id = rsp.obligation_id
        and cc.arrears_hold_through >= rsp.invoice_window_start
        and cc.end_date < rsp.invoice_window_start
        and rsp.service_period_start <= cc.end_date
        and (cl.end_date is null or rsp.service_period_start < cl.end_date)
        and not exists (
          select 1
          from client_contracts current_cc
          where current_cc.tenant = cc.tenant
            and current_cc.contract_id = cc.contract_id
            and current_cc.client_id = cc.client_id
            and current_cc.is_active = true
            and current_cc.start_date < rsp.invoice_window_end
            and (current_cc.end_date is null or current_cc.end_date >= rsp.invoice_window_start)
        )
    )`,
  bindings: [RELEASED, ...(tenantParam ? [tenantParam] : [])],
});

/** Marks the assignments that have ended by `now`; see the header. */
async function recordEndedAssignments(conn, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  // migration-lint: allow 5 - the cutoff must commit with the column's DDL: a rerun skips this once the column exists, so batches committed separately could leave cutoffs missing for good after an interruption
  await conn.raw(
    'update client_contracts set arrears_hold_through = ? where end_date < ? and arrears_hold_through is null',
    [today, today],
  );
}

async function holdEndedContractFinalPeriods(knex) {
  const candidates = holdable();
  const { rows: tenants } = await knex.raw(
    `select distinct rsp.tenant from recurring_service_periods rsp where ${candidates.sql}`,
    candidates.bindings,
  );

  const heldByTenant = {};
  for (const { tenant } of tenants) {
    heldByTenant[tenant] = await knex.transaction(async (trx) => {
      // The lock every billing mutation holds (shared/billingClients/billingMutationLock).
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(? || ':billing-semantics', 0))", [tenant]);
      // migration-lint: allow 5 - a single-row upsert keyed by tenant, made to take that tenant's billing lock
      await trx.raw(
        'insert into billing_semantics_locks (tenant) values (?) on conflict (tenant) do update set tenant = excluded.tenant',
        [tenant],
      );
      const rows = holdable(tenant);
      // migration-lint: allow 5 - one tenant per transaction, and the rows are limited to unbilled arrears periods that start by an ended contract's end date and are invoiced after it (its last ones); all of a tenant's holds commit under one billing lock, so no invoice run sees some held and others still due
      const result = await trx.raw(
        `update recurring_service_periods as rsp
         set lifecycle_state = 'skipped', provenance_kind = 'repair', reason_code = ?, updated_at = ?
         where rsp.tenant = ? and ${rows.sql}`,
        [HELD, new Date().toISOString(), tenant, ...rows.bindings],
      );
      return result.rowCount;
    });
    console.log(`[hold_ended_contract_final_periods] tenant ${tenant}: held ${heldByTenant[tenant]} period(s)`);
  }

  const total = Object.values(heldByTenant).reduce((sum, count) => sum + count, 0);
  console.log(`[hold_ended_contract_final_periods] held ${total} period(s) in ${tenants.length} tenant(s)`);
  return { heldByTenant, total };
}

exports.recordEndedAssignments = recordEndedAssignments;
exports.holdEndedContractFinalPeriods = holdEndedContractFinalPeriods;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('client_contracts', 'arrears_hold_through'))) {
    await knex.transaction(async (trx) => {
      // Lets Citus run the DDL and the multi-shard update in one transaction.
      await trx.raw("set local citus.multi_shard_modify_mode = 'sequential'");
      await trx.raw('alter table client_contracts add column arrears_hold_through date');
      await recordEndedAssignments(trx);
    });
  }
  await holdEndedContractFinalPeriods(knex);
};

// Deliberately nothing: making held periods due again would let them be invoiced.
exports.down = async function down() {};
