import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Stored = { file_id: string; storage_path: string; metadata: { invoice_id: string }; bytes: string };
const world = vi.hoisted(() => ({
  stored: [] as Stored[], deleted: [] as string[], scopes: [] as unknown[],
  publish: vi.fn(), waitForRequest: vi.fn(), beginRequest: vi.fn(), clearRequest: vi.fn(), unreadable: new Set<string>(),
}));
vi.mock('@alga-psa/event-bus', () => ({ getEventBus: () => ({ beginRequest: world.beginRequest, waitForRequest: world.waitForRequest, clearRequest: world.clearRequest }) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: world.publish }));
vi.mock('@alga-psa/db', () => ({
  getConnection: async () => ({}),
  tenantDb: (_knex: unknown, tenant: string) => ({ table: () => {
    let ids: string[] = [];
    const query = {
      where: () => query,
      whereRaw: (_sql: string, bindings: unknown[]) => { world.scopes.push(tenant, ...bindings); if (Array.isArray(bindings[0])) ids = bindings[0]; return query; },
      select: async () => world.stored.filter(file => ids.includes(file.metadata.invoice_id) && !world.deleted.includes(file.file_id)),
    };
    return query;
  } }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({ StorageProviderFactory: { createProvider: async () => ({
  getReadStream: async (path: string) => {
    if (world.unreadable.has(path)) throw new Error('gone');
    return Readable.from([Buffer.from(world.stored.find(file => file.storage_path === path)!.bytes)]);
  },
}) } }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: { deleteSystemArtifact: async (_tenant: string, fileId: string) => { world.deleted.push(fileId); return true; } } }));

import { EventSchemas } from '@alga-psa/event-schemas';
import { forwardingInvoicePdfExportRenderer } from '../tenant-export-invoice-pdfs';

const tenant = '6d1f7f0e-6f0a-4b1c-9b46-1f2f3a4b5c6d';
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'forwarded-invoice-pdfs-'));
  vi.resetAllMocks();
  world.stored.length = world.deleted.length = world.scopes.length = 0;
  world.unreadable.clear();
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const store = (...invoiceIds: string[]) => world.stored.push(...invoiceIds.map(invoice_id => ({ file_id: `file-${invoice_id}`, storage_path: `path-${invoice_id}`, metadata: { invoice_id }, bytes: `%PDF ${invoice_id}` })));
const render = (invoiceIds: string[], signal?: AbortSignal) => forwardingInvoicePdfExportRenderer.render({ tenant, userId: 'user', exportJobId: 'export', attempt: 2, invoiceIds, directory, signal });
const requests = () => world.publish.mock.calls.map(([event]) => event.payload);

describe('invoice PDFs the worker asks the server for', () => {
  it('asks once per batch, takes what the server stored and deletes it there', async () => {
    world.waitForRequest.mockImplementation(async () => { store('a', 'b'); });
    const results = await render(['a', 'b', 'c']);

    expect(requests()).toHaveLength(1);
    const event = EventSchemas.MAINTENANCE_JOB_REQUESTED.parse({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), ...world.publish.mock.calls[0][0] });
    // Without a request id of the event's own: the subscriber would answer before anything is rendered.
    expect(event.payload).toMatchObject({ tenantId: tenant, jobName: 'tenant-export-invoice-pdfs', data: { tenantId: tenant, userId: 'user', exportJobId: 'export', attempt: 2, invoiceIds: ['a', 'b', 'c'] } });
    expect(event.payload.requestId).toBeUndefined();
    expect(world.beginRequest).toHaveBeenCalledWith(event.payload.data!.replyTo, expect.any(Number));
    expect(world.waitForRequest).toHaveBeenCalledWith(event.payload.data!.replyTo, expect.any(Number));

    expect(results).toEqual([
      ...['a', 'b'].map(invoiceId => ({ invoiceId, path: join(directory, `invoice-pdf-${invoiceId}.pdf`), size: 6, sha256: createHash('sha256').update(`%PDF ${invoiceId}`).digest('hex') })),
      { invoiceId: 'c', error: expect.any(String) },
    ]);
    expect(await readFile(join(directory, 'invoice-pdf-a.pdf'), 'utf8')).toBe('%PDF a');
    expect(world.deleted).toEqual(['file-a', 'file-b']);
    expect(world.scopes).toEqual(expect.arrayContaining([tenant, 'invoice-pdf', 'export', '2']));
  });

  it('asks once more for what is left when a server did not answer', async () => {
    world.waitForRequest
      .mockImplementationOnce(async () => { store('a'); throw new Error('Timed out waiting for server execution request x'); })
      .mockImplementationOnce(async () => { store('b'); });
    const results = await render(['a', 'b']);
    expect(requests().map(payload => payload.data.invoiceIds)).toEqual([['a', 'b'], ['b']]);
    expect(results.every(result => 'path' in result)).toBe(true);

    world.publish.mockClear();
    world.waitForRequest.mockRejectedValue(new Error('Timed out waiting for server execution request y'));
    expect(await render(['c'])).toEqual([{ invoiceId: 'c', error: expect.any(String) }]);
    expect(requests()).toHaveLength(2);
  });

  it('does not ask again when the server says that the batch failed', async () => {
    world.waitForRequest.mockRejectedValue(new Error('database gone'));
    expect(await render(['a'])).toEqual([{ invoiceId: 'a', error: expect.any(String) }]);
    expect(requests()).toHaveLength(1);
  });

  it('counts a stored file it cannot read as a failure, and still deletes it', async () => {
    world.waitForRequest.mockImplementation(async () => { store('a'); world.unreadable.add('path-a'); });
    expect(await render(['a'])).toEqual([{ invoiceId: 'a', error: expect.any(String) }]);
    expect(world.deleted).toEqual(['file-a']);
  });

  it('stops waiting when the export ends', async () => {
    const ended = new AbortController();
    world.waitForRequest.mockImplementation(() => { ended.abort(new Error('cancelled')); return new Promise(() => {}); });
    await expect(render(['a'], ended.signal)).rejects.toThrow('cancelled');
    expect(world.clearRequest).toHaveBeenCalled();
  });
});
