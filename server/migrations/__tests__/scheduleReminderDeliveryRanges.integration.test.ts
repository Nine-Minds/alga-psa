import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { getScheduleOccurrenceDeliveryEntryId } from '@alga-psa/shared/models/scheduleEntry';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const migration = require('../20261205045000_add_schedule_recurrence_delivery_ranges.cjs');

it('keeps the historical delivery key with the live segment when older splits share its start', async () => {
  wireLocalTestDbEnv();
  const db = await createTestDbConnection({ recreate: false });
  try {
    await db.transaction(async (trx) => {
      await trx.raw(`CREATE TEMP TABLE schedule_entries (
        tenant uuid NOT NULL, entry_id uuid NOT NULL, scheduled_start timestamptz,
        recurrence_series_id uuid, recurrence_occurrence_start timestamptz,
        is_recurring boolean NOT NULL, recurrence_pattern jsonb,
        PRIMARY KEY (tenant, entry_id)
      ) ON COMMIT DROP`);

      const start = new Date('2027-01-06T15:00:00Z');
      const earlier = new Date('2027-01-04T15:00:00Z');
      const tenant = '00000000-0000-0000-0000-000000000001';
      const otherTenant = '00000000-0000-0000-0000-000000000002';
      const root = '10000000-0000-0000-0000-000000000001';
      const live = '10000000-0000-0000-0000-000000000002';
      const empty = '10000000-0000-0000-0000-000000000003';
      const pattern = { frequency: 'daily', interval: 1, timeZone: 'America/New_York' };
      const cutoff = { endDate: new Date(start.getTime() - 1), endDateKind: 'instant' };
      const entries = () => trx('schedule_entries');
      await entries().insert([
        { tenant, entry_id: root, is_recurring: true, scheduled_start: earlier,
          recurrence_pattern: { ...pattern, startDate: earlier, ...cutoff } },
        { tenant, entry_id: empty, is_recurring: true, scheduled_start: start, recurrence_series_id: root,
          recurrence_pattern: { ...pattern, startDate: start, ...cutoff } },
        { tenant, entry_id: live, is_recurring: true, scheduled_start: start, recurrence_series_id: root,
          recurrence_pattern: { ...pattern, startDate: start } },
        { tenant: otherTenant, entry_id: root, is_recurring: true, scheduled_start: start,
          recurrence_pattern: { ...pattern, startDate: start } },
      ]);
      await migration.up(trx);

      const rootRow = await entries().where({ tenant, entry_id: root }).first();
      const emptyRow = await entries().where({ tenant, entry_id: empty }).first();
      const liveRow = await entries().where({ tenant, entry_id: live }).first();
      const otherRow = await entries().where({ tenant: otherTenant, entry_id: root }).first();
      expect(getScheduleOccurrenceDeliveryEntryId(rootRow, earlier)).toBe(root);
      expect(getScheduleOccurrenceDeliveryEntryId(liveRow, start)).toBe(root);
      expect(new Set([rootRow, emptyRow, liveRow].map((row) => getScheduleOccurrenceDeliveryEntryId(row, start))).size).toBe(3);
      expect(otherRow.recurrence_delivery_ranges).toBeNull();

      await migration.up(trx);
      expect(await entries().orderBy(['tenant', 'entry_id'])).toEqual([rootRow, liveRow, emptyRow, otherRow]);
    });
  } finally {
    await db.destroy();
  }
}, 90_000);
