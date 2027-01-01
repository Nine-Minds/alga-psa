/**
 * The conversion gate: how many conversions one host may hold at once.
 *
 * The number matters because it multiplies a memory ceiling: the worker pod is
 * limited to 2 GiB and polls for up to ten activities, so without a gate three
 * concurrent imports OOM-kill it and every unrelated job with it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  activeConversions,
  conversionMemoryBudgetMb,
  maxConcurrentConversions,
  tryAcquireConversionSlot,
} from './conversionSlots';
import { CONVERSION_WORKER_MEMORY_LIMIT_MB } from './conversionThresholds';

const released: Array<() => void> = [];

afterEach(() => {
  while (released.length > 0) released.pop()!();
  delete process.env.MIGRATION_CONVERSION_CONCURRENCY;
});

function acquire(): (() => void) | null {
  const release = tryAcquireConversionSlot();
  if (release) released.push(release);
  return release;
}

describe('conversion slots', () => {
  it('allows one conversion per host by default', () => {
    expect(maxConcurrentConversions()).toBe(1);
    expect(conversionMemoryBudgetMb()).toBe(CONVERSION_WORKER_MEMORY_LIMIT_MB);
    expect(acquire()).toBeTypeOf('function');
    expect(activeConversions()).toBe(1);
    // The second conversion is refused rather than queued: the caller hands its
    // job back to the runner instead of holding an activity slot.
    expect(acquire()).toBeNull();
  });

  it('frees the slot once, however often the release is called', () => {
    const release = tryAcquireConversionSlot()!;
    release();
    release();
    expect(activeConversions()).toBe(0);
    expect(acquire()).toBeTypeOf('function');
  });

  it('honours a bigger budget on a host that has the memory, and never goes below one', () => {
    process.env.MIGRATION_CONVERSION_CONCURRENCY = '3';
    expect(maxConcurrentConversions()).toBe(3);
    expect(conversionMemoryBudgetMb()).toBe(3 * CONVERSION_WORKER_MEMORY_LIMIT_MB);
    expect(acquire()).toBeTypeOf('function');
    expect(acquire()).toBeTypeOf('function');
    expect(acquire()).toBeTypeOf('function');
    expect(acquire()).toBeNull();

    for (const value of ['0', '-2', 'many', '']) {
      process.env.MIGRATION_CONVERSION_CONCURRENCY = value;
      expect(maxConcurrentConversions()).toBe(1);
    }
  });
});
