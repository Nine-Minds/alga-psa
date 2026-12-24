const { randomUUID } = require('node:crypto');
const { tenantDb } = require('./utils/tenantDb.cjs');

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE schedule_entries ADD COLUMN IF NOT EXISTS recurrence_delivery_ranges jsonb');

  // Existing unchanged splits shared a single series key. Their stored starts
  // mark the partition boundaries, including where an earlier rule was extended.
  // Splitting at a segment's first slot leaves an empty segment with the same
  // start. Place it before the live segment, which inherits the old key.
  const bySeries = `
    PARTITION BY tenant, COALESCE(recurrence_series_id, entry_id)
    ORDER BY scheduled_start, (
      recurrence_pattern->>'endDateKind' = 'instant'
      AND recurrence_pattern->>'endDate' = to_char(
        (scheduled_start - interval '1 millisecond') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      )
    ) IS NOT TRUE, entry_id
  `;
  const segments = tenantDb(knex, 'schedule-delivery-range-backfill')
    .unscoped('schedule_entries', 'find existing split schedule series across tenants')
    .where('is_recurring', true)
    .whereNotNull('scheduled_start')
    .whereNull('recurrence_occurrence_start')
    .select('tenant', 'entry_id', 'scheduled_start', 'recurrence_delivery_ranges', knex.raw(`
      COALESCE(recurrence_series_id, entry_id) AS series_id,
      lag(scheduled_start) OVER (${bySeries}) AS previous_start,
      lead(scheduled_start) OVER (${bySeries}) AS next_start
    `));
  const rows = await knex.from(segments.as('segments'))
    .whereNull('recurrence_delivery_ranges')
    .andWhere((query) => query.whereNotNull('previous_start').orWhereNotNull('next_start'));

  for (const segment of rows) {
    const ranges = [];
    if (segment.previous_start) {
      ranges.push({ startsAt: null, entryId: randomUUID() });
      ranges.push({ startsAt: new Date(segment.scheduled_start).getTime(), entryId: segment.series_id });
    }
    if (segment.next_start) {
      ranges.push({ startsAt: new Date(segment.next_start).getTime(), entryId: randomUUID() });
    }
    await tenantDb(knex, segment.tenant).table('schedule_entries')
      .where('entry_id', segment.entry_id)
      .whereNull('recurrence_delivery_ranges')
      .update({ recurrence_delivery_ranges: JSON.stringify(ranges) });
  }
};

exports.down = function down(knex) {
  return knex.raw('ALTER TABLE schedule_entries DROP COLUMN IF EXISTS recurrence_delivery_ranges');
};
