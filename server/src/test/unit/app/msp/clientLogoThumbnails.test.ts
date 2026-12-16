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

import { loadClientLogoThumbnails } from '@/lib/loadClientLogoThumbnails';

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
