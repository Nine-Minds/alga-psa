import { expect, it, vi } from 'vitest';
import { isRecordFieldHidden } from '@alga-psa/authorization/recordProjection';
import { TimeEntryService } from '../../../lib/api/services/TimeEntryService';
import { ForbiddenError } from '../../../lib/api/middleware/apiMiddleware';

const scope = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/scheduling/lib/timeEntryAuthorizationSql', () => ({ resolveFullTimeEntryReadScope: scope }));
vi.mock('@alga-psa/scheduling/lib/timeEntryMode', () => ({ resolveTimeEntryMode: async () => 'commercial' }));
vi.mock('@alga-psa/scheduling/lib/timeSource', () => ({ delegateRest: async () => ({ handled: false }) }));

it.each(['start_time', 'end_time', 'billable_duration', 'duration_hours'])(
  'rejects duration filters and statistics before querying when %s is hidden', async field => {
    const service = new TimeEntryService();
    const context = { tenant: 'tenant', userId: 'reader' } as Parameters<typeof service.list>[1];
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    scope.mockResolvedValue({
      isFieldHidden: (name: string) => isRecordFieldHidden('time_entry', name, [field]),
    });
    for (const filters of [{ duration_min: 0 }, { duration_max: 60 }]) {
      await expect(service.list({ filters }, context)).rejects.toBeInstanceOf(ForbiddenError);
    }
    await expect(service.getTimeEntryStatistics({ date_from: '2026-02-01' }, context)).rejects.toBeInstanceOf(ForbiddenError);
  },
);
