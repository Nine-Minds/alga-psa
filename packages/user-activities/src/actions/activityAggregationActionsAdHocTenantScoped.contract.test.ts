import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const aggregationSource = readFileSync(resolve(__dirname, 'activityAggregationActions.ts'), 'utf8');
const pipelineSource = readFileSync(
  resolve(__dirname, '../../../scheduling/src/lib/scheduleReadPipeline.ts'),
  'utf8'
);

describe('activity aggregation ad-hoc helper tenant-scoped query contract', () => {
  it('routes ad-hoc schedule reads through the shared viewer-aware pipeline with structural tenant scoping', () => {
    expect(aggregationSource).toContain('getAdHocActivityEntriesForUser(');
    expect(aggregationSource).not.toContain('async function fetchAdHocEntriesForUser');

    const start = pipelineSource.indexOf('export async function readAdHocScheduleEntriesForViewer');
    expect(start).toBeGreaterThanOrEqual(0);
    const section = pipelineSource.slice(start);

    expect(section).toContain(".table('schedule_entries");
    expect(section).toContain(".table('schedule_entries as se");
    expect(section).toContain(".table('schedule_entry_assignees");

    expect(section).not.toContain("knex('schedule_entries as se')");
    expect(section).not.toContain(".where('se.tenant', tenant)");
    expect(section).not.toContain("knex('schedule_entry_assignees')");
    expect(section).not.toContain(".where('tenant', tenant)");
  });
});
