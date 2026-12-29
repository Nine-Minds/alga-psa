import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { publishExtension } from './publish';

describe('SDK extension publishing', () => {
  it('uses the API key and opaque staging ID for authenticated publication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alga-sdk-publish-'));
    const bundle = join(dir, 'bundle.tar.zst');
    const stagingId = randomUUID();
    const key = randomUUID();
    const logger = { info: vi.fn(), warn: vi.fn() };
    try {
      writeFileSync(bundle, 'mock transfer bytes');
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ upload: { stagingId } }))
        .mockResolvedValueOnce(Response.json({ extension: { id: 'registry' }, version: { id: 'version', version: '2.1.9' }, contentHash: 'hash' }));
      const result = await publishExtension({
        projectPath: bundle, apiKey: key, tenantId: randomUUID(), install: false, fetchImpl, logger,
      });
      expect(result.success).toBe(true);
      for (const [, options] of fetchImpl.mock.calls) {
        const headers = new Headers(options?.headers);
        expect(headers.get('x-api-key')).toEqual(key);
        expect(headers.has('x-alga-admin')).toBe(false);
        expect(headers.has('x-tenant-id')).toBe(false);
      }
      expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({ stagingId });

      fetchImpl.mockResolvedValueOnce(Response.json({ error: 'Forbidden' }, { status: 403 }));
      const denied = await publishExtension({
        projectPath: bundle, apiKey: randomUUID(), tenantId: randomUUID(), install: false, fetchImpl, logger,
      });
      expect(denied.success).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
