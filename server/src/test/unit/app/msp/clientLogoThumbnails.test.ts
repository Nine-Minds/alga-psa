import { Readable } from 'node:stream';
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  logoUrls: vi.fn(),
  select: vi.fn(),
  authorize: vi.fn(),
  read: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action({ user_id: 'user' }, { tenant: 'tenant' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => {
    const query = { whereIn: () => query, where: () => query, whereBetween: () => query, select: mocks.select };
    return { table: () => query };
  },
  withTransaction: (_: unknown, read: (trx: object) => unknown) => read({}),
}));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getAuthorizedDocumentByFileId: mocks.authorize,
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrlsBatch: mocks.logoUrls }));
vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: { createProvider: async () => ({ getReadStream: mocks.read }) },
}));

import { loadClientLogoThumbnails, loadClientLogoThumbnailStreams } from '@/lib/loadClientLogoThumbnails';

const allowed = 'a1000000-0000-4000-8000-000000000000';
const denied = 'b1000000-0000-4000-8000-000000000000';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.logoUrls.mockResolvedValue(new Map([
    ['client-allowed', `/api/documents/view/${allowed}?t=1`],
    ['client-denied', `/api/documents/view/${denied}?t=1`],
    ['external', 'https://example.com/api/documents/view/logo'],
  ]));
  mocks.select.mockResolvedValue([
    { file_id: allowed, mime_type: 'image/png', storage_path: 'allowed' },
    { file_id: denied, mime_type: 'image/png', storage_path: 'denied' },
  ]);
  mocks.authorize.mockImplementation(async (_trx, _tenant, _user, fileId) =>
    fileId === allowed ? { document_id: 'visible-document' } : null);
});

it('embeds only authorized, avatar-sized raster thumbnails', async () => {
  const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#3662aa' } }).png().toBuffer();
  mocks.read.mockResolvedValue(Readable.from([png]));
  const result = await loadClientLogoThumbnails(['client-allowed', 'client-denied', 'external']);

  expect(mocks.read.mock.calls).toEqual([['allowed']]);
  expect(Object.keys(result)).toEqual(['client-allowed']);
  const [contentType, base64] = result['client-allowed'].split(',');
  expect(contentType).toBe('data:image/webp;base64');
  const metadata = await sharp(Buffer.from(base64, 'base64')).metadata();
  expect(metadata).toMatchObject({ width: 96, height: 96, format: 'webp' });
});

it('omits a stream that exceeds the source byte limit', async () => {
  mocks.read.mockResolvedValue(Readable.from([Buffer.alloc(2 * 1024 * 1024 + 1)]));

  await expect(loadClientLogoThumbnails(['client-allowed'])).resolves.toEqual({});
});

it('keeps every worker busy: a skipped or failing logo never stops the rest, and reads stay at four at a time', async () => {
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#3662aa' } }).png().toBuffer();
  const ids = Array.from({ length: 10 }, (_, i) => `c${i}000000-0000-4000-8000-000000000000`);
  mocks.logoUrls.mockResolvedValue(new Map(ids.map((id, i) => [`client-${i}`, `/api/documents/view/${id}`])));
  mocks.select.mockResolvedValue(ids.map((id) => ({ file_id: id, mime_type: 'image/png', storage_path: id })));
  // Logos 0 (denied) and 1 (unreadable) are skipped; the other eight must still load.
  mocks.authorize.mockImplementation(async (_t, _tn, _u, fileId) => (fileId === ids[0] ? null : { document_id: 'd' }));
  let active = 0;
  let peak = 0;
  mocks.read.mockImplementation(async (path: string) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    if (path === ids[1]) throw new Error('unreadable');
    return Readable.from([png]);
  });
  const result = await loadClientLogoThumbnails(ids.map((_, i) => `client-${i}`));
  expect(Object.keys(result).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `client-${i + 2}`));
  expect(peak).toBeLessThanOrEqual(4);
});


it('settles each logo on its own: a fast logo resolves while a slow one is still reading', async () => {
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#3662aa' } }).png().toBuffer();
  const fast = 'f1000000-0000-4000-8000-000000000000';
  const slow = 'f2000000-0000-4000-8000-000000000000';
  mocks.logoUrls.mockResolvedValue(new Map([['client-fast', `/api/documents/view/${fast}`], ['client-slow', `/api/documents/view/${slow}`]]));
  mocks.select.mockResolvedValue([
    { file_id: fast, mime_type: 'image/png', storage_path: 'fast' },
    { file_id: slow, mime_type: 'image/png', storage_path: 'slow' },
  ]);
  mocks.authorize.mockResolvedValue({ document_id: 'd' });
  let releaseSlow: () => void = () => undefined;
  mocks.read.mockImplementation(async (path: string) => {
    if (path === 'slow') await new Promise<void>((resolve) => { releaseSlow = resolve; });
    return Readable.from([png]);
  });

  const streams = await loadClientLogoThumbnailStreams(['client-fast', 'client-slow']);
  await expect(streams['client-fast']).resolves.toMatch(/^data:image\/webp;base64,/);
  let slowSettled = false;
  void streams['client-slow'].then(() => { slowSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slowSettled).toBe(false);
  releaseSlow();
  await expect(streams['client-slow']).resolves.toMatch(/^data:image\/webp;base64,/);
});

it('a denied logo settles to null and is absent from the aggregate', async () => {
  mocks.read.mockResolvedValue(Readable.from([Buffer.from('x')]));
  const streams = await loadClientLogoThumbnailStreams(['client-allowed', 'client-denied']);
  await expect(streams['client-denied']).resolves.toBeNull();
  await expect(loadClientLogoThumbnails(['client-denied'])).resolves.toEqual({});
});
