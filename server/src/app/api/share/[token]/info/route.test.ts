import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));

// Every query step returns the builder; first() answers with the row set for that table.
vi.mock('@alga-psa/db', () => {
  const query = (table: string) => {
    const builder: any = { first: async () => db.rows[table.split(' ')[0]] };
    for (const step of ['select', 'where']) builder[step] = () => builder;
    return builder;
  };
  return {
    getConnection: async () => ({}),
    tenantDb: () => ({ unscoped: query, table: query, tenantJoin: () => undefined }),
  };
});
vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@alga-psa/storage/productArtifacts', () => ({ isProductArtifact: () => false }));

import { GET } from './route';

const share = {
  tenant: 'tenant-1',
  is_revoked: false,
  expires_at: null,
  max_downloads: null,
  download_count: 0,
  file_id: 'file-1',
};

const getInfo = async (token = 'token-1') => {
  const response = await GET(new NextRequest('http://localhost/api/share/token-1/info'), {
    params: Promise.resolve({ token }),
  });
  return { status: response.status, body: await response.json() };
};

describe('GET /api/share/[token]/info failure codes', () => {
  beforeEach(() => {
    db.rows = {};
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it.each([
    ['unknown link', undefined, 'Invalid share link', 'invalid'],
    ['revoked link', { ...share, is_revoked: true }, 'Share link has been revoked', 'revoked'],
    ['expired link', { ...share, expires_at: '2020-01-01T00:00:00Z' }, 'Share link has expired', 'expired'],
    ['used-up link', { ...share, max_downloads: 3, download_count: 3 }, 'Download limit exceeded', 'download_limit_reached'],
    ['link to a deleted file', share, 'File not found', 'file_not_found'],
  ])('names the reason for an %s and keeps the text and status', async (_name, row, error, code) => {
    db.rows.document_share_links = row;

    expect(await getInfo()).toEqual({ status: 404, body: { error, code } });
  });

  it('reports a missing token as invalid', async () => {
    expect(await getInfo('')).toEqual({ status: 400, body: { error: 'Token is required', code: 'invalid' } });
  });
});
