import { describe, expect, it } from 'vitest';
import { EntraSyncResultAggregator } from '@ee/lib/integrations/entra/sync/syncResultAggregator';

describe('EntraSyncResultAggregator', () => {
  it('T108: tracks created counter accurately across increment and add operations', () => {
    const aggregator = new EntraSyncResultAggregator();

    aggregator.increment('created');
    aggregator.increment('created', 2);
    aggregator.add({ created: 3 });
    aggregator.increment('created', 0);
    aggregator.increment('created', -5);

    expect(aggregator.toJSON()).toEqual({
      created: 6,
      linked: 0,
      updated: 0,
      ambiguous: 0,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('T109: tracks linked counter accurately across increment and add operations', () => {
    const aggregator = new EntraSyncResultAggregator();

    aggregator.increment('linked', 2);
    aggregator.add({ linked: 4 });
    aggregator.increment('linked');
    aggregator.increment('linked', NaN);

    expect(aggregator.toJSON()).toEqual({
      created: 0,
      linked: 7,
      updated: 0,
      ambiguous: 0,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('T110: tracks ambiguous counter accurately per tenant run accumulation', () => {
    const aggregator = new EntraSyncResultAggregator();

    aggregator.increment('ambiguous');
    aggregator.add({ ambiguous: 2, created: 1 });
    aggregator.increment('ambiguous', 3);

    expect(aggregator.toJSON()).toEqual({
      created: 1,
      linked: 0,
      updated: 0,
      ambiguous: 6,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('tracks the conflict counter and keeps it in the summary shape', () => {
    const aggregator = new EntraSyncResultAggregator();

    aggregator.increment('conflict');
    aggregator.add({ conflict: 2, created: 1 });

    expect(aggregator.toJSON()).toEqual({
      created: 1,
      linked: 0,
      updated: 0,
      ambiguous: 0,
      conflict: 3,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it('T007: tracks the failed counter across increment and add operations', () => {
    const aggregator = new EntraSyncResultAggregator();

    aggregator.increment('failed');
    aggregator.add({ failed: 2, created: 1 });

    expect(aggregator.toJSON()).toEqual({
      created: 1,
      linked: 0,
      updated: 0,
      ambiguous: 0,
      conflict: 0,
      dismissed: 0,
      inactivated: 0,
      skipped: 0,
      failed: 3,
    });
  });
});
