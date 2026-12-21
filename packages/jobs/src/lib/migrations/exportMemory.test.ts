import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportMemoryBudget, reserveExportMemory, reservedExportMemory, WorkspaceExportTooLargeError } from './exportMemory';

const MIB = 1024 * 1024;
const estimate = (mb: number) => ({ heapBytes: mb * MIB, rows: 1, textBytes: 1, largestEntity: 'ticket_comments' });

describe('the memory exports may use in one process', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is half of the heap unless the installation states it', () => {
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '');
    expect(exportMemoryBudget()).toBeGreaterThan(0);
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '300');
    expect(exportMemoryBudget()).toBe(300 * MIB);
  });

  it('refuses an export that would not fit alone, with both numbers and the entity', async () => {
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '100');
    const error = await reserveExportMemory(estimate(101), () => {}).catch(caught => caught);
    expect(error).toBeInstanceOf(WorkspaceExportTooLargeError);
    expect(error).toMatchObject({ requiredMb: 101, availableMb: 100, entity: 'ticket_comments' });
    expect(reservedExportMemory()).toBe(0);
  });

  it('lets small exports run together and makes one that does not fit wait for its turn', async () => {
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '100');
    const first = await reserveExportMemory(estimate(60), () => {}, 1);
    const second = await reserveExportMemory(estimate(30), () => {}, 1);
    let admitted = false;
    const waiting = reserveExportMemory(estimate(50), () => {}, 1).then(release => { admitted = true; return release; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(admitted).toBe(false);
    first();
    first();
    const third = await waiting;
    expect(reservedExportMemory()).toBe(80 * MIB);
    second();
    third();
    expect(reservedExportMemory()).toBe(0);
  });

  it('stops waiting when the export is cancelled', async () => {
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '100');
    const release = await reserveExportMemory(estimate(100), () => {}, 1);
    await expect(reserveExportMemory(estimate(1), () => { throw new Error('cancelled'); }, 1)).rejects.toThrow('cancelled');
    release();
    expect(reservedExportMemory()).toBe(0);
  });
});
