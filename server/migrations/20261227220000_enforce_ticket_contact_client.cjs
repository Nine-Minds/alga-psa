'use strict';

const { hasCitus, hasConstraint, isDistributed, truncateLocalHeaps } = require('./utils/citusDistribution.cjs');

const CONTACT_INDEX = 'contacts_tenant_contact_client_unique';
const TICKET_FK = 'tickets_contact_same_client_fk';

// Missing or cross-client contacts cannot receive ticket data. Keep each
// ticket and its history and clear only the invalid requester reference.
const INVALID_CONTACT = `
  t.contact_name_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.contacts c
     WHERE c.tenant = t.tenant AND c.contact_name_id = t.contact_name_id
       AND c.client_id = t.client_id
  )
`;

exports.up = async function up(knex) {
  if (await hasConstraint(knex, 'public.tickets', TICKET_FK)) return;
  const citus = await hasCitus(knex);
  if (citus) {
    const contactsDistributed = await isDistributed(knex, 'public.contacts');
    const ticketsDistributed = await isDistributed(knex, 'public.tickets');
    if (contactsDistributed !== ticketsDistributed) {
      throw new Error('Tickets and contacts must be colocated to enforce their client ownership relationship');
    }
    if (contactsDistributed) {
      // This helper checks the complete FK closure before truncating parent heaps.
      // Local referencing tables can contain real data and must never be truncated.
      await truncateLocalHeaps(knex, ['public.contacts', 'public.tickets']);
      await knex.raw("SET LOCAL citus.multi_shard_modify_mode TO 'sequential'");
    }
  }

  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await knex.raw('LOCK TABLE public.contacts, public.tickets IN SHARE ROW EXCLUSIVE MODE');
  const { rows: [{ count }] } = await knex.raw(`SELECT count(*) AS count FROM public.tickets t WHERE ${INVALID_CONTACT}`);
  console.log(`[ticket-contact-client] mismatches before repair: ${count}`);
  const repaired = count === '0' || count === 0
    ? 0
    // migration-lint: allow 5 - one unbatched repair under the table lock, so no new mismatch can appear before the constraint; ticket writes wait for it
    : (await knex.raw(`UPDATE public.tickets t SET contact_name_id = NULL WHERE ${INVALID_CONTACT}`)).rowCount;
  console.log(`[ticket-contact-client] cleared references: ${repaired}`);

  // migration-lint: allow 1 - built in the same transaction as the repair and the constraint; contact writes wait while it builds
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ?? ON public.contacts (tenant, contact_name_id, client_id)
  `, [CONTACT_INDEX]);
  // A client merge reparents contacts and their tickets in separate statements
  // in one transaction. Enforce the final relationship at commit. Adding the
  // validated FK in one statement also works on Citus versions with limited
  // support for validating a previously unvalidated distributed constraint.
  // migration-lint: allow 2 - validated in one statement because Citus has limited support for validating a distributed NOT VALID constraint; scans tickets under lock
  // migration-lint: allow 7 - the hasConstraint early return at the top of up() makes a rerun a no-op
  await knex.raw(`
    ALTER TABLE public.tickets ADD CONSTRAINT ??
      FOREIGN KEY (tenant, contact_name_id, client_id)
      REFERENCES public.contacts (tenant, contact_name_id, client_id)
      DEFERRABLE INITIALLY DEFERRED
  `, [TICKET_FK]);
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE public.tickets DROP CONSTRAINT IF EXISTS ??', [TICKET_FK]);
  await knex.raw('DROP INDEX IF EXISTS public.??', [CONTACT_INDEX]);
  // Repaired references cannot be restored safely.
};

exports.config = { transaction: true };
