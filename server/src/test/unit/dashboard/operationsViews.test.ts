import { describe, expect, it } from 'vitest';
import { makeWidget, overview } from '@/lib/operationsDashboard/model';
import { viewSchema } from '@/lib/operationsDashboard/views';

describe('dashboard view input', () => {
  const input = { name: '  My day ', shared: false, layout: overview };
  it('keeps only a bounded layout and a trimmed name', () => {
    expect(viewSchema.parse(input)).toEqual({ ...input, name: 'My day' });
    for (const extra of [{ name: ' ' }, { name: 'x'.repeat(81) }, { owner_id: 'other' }, { data: {} }, { tenant: 'other' }]) {
      expect(viewSchema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });

  it('rejects duplicate, empty, invalid and unbounded widgets and periods', () => {
    const open = makeWidget('open');
    for (const invalid of [
      { widgets: [] }, { widgets: [open, open] }, { widgets: [{ ...open, kind: 'other' }] },
      { widgets: [{ ...open, width: 5 }] }, { widgets: [{ ...open, height: 0 }] },
      { widgets: [{ ...open, width: 1.5 }] }, { days: 365 }, { myTickets: 'yes' },
    ]) {
      expect(viewSchema.safeParse({ ...input, layout: { ...overview, ...invalid } }).success).toBe(false);
    }
  });
});
