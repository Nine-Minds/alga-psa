import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { isLegacyMaintenanceSchedule } from '../retireLegacyMaintenanceTrackers';

const jobName = 'opportunity-discipline';
const tenant = randomUUID();
const scheduleId = `${jobName}:${tenant}`;

it('recognizes only an allowlisted legacy job with one canonical tenant UUID', () => {
  expect(isLegacyMaintenanceSchedule(scheduleId)).toBe(true);
  for (const id of [`${jobName}:some-tenant`, `${scheduleId}:extra`, `other:${tenant}`, `maintenance-fanout:${jobName}`]) {
    expect(isLegacyMaintenanceSchedule(id)).toBe(false);
  }
});
