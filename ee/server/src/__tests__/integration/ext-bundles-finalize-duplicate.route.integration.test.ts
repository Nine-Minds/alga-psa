import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));

import * as extBundleActions from '@ee/lib/actions/extBundleActions';
import { DUPLICATE_EXTENSION_VERSION_CODE, DuplicateExtensionVersionError } from '@ee/lib/extensions/registry-v2';
import { POST } from '@ee/app/api/ext-bundles/finalize/route';
import { createTestApiKey } from '../../../../../server/src/test/e2e/utils/apiTestHelpers';
import { bootExtensionAuth, stagingKey, type ExtensionAuthHarness } from './helpers/extensionAuthHarness';

describe('ext-bundles/finalize duplicate version response', () => {
  let h: ExtensionAuthHarness;
  let apiKey: string;

  const finalizeRequest = () => new NextRequest('http://localhost/api/ext-bundles/finalize', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'x-tenant-id': h.tenant,
    },
    body: JSON.stringify({ key: stagingKey(h.tenant) }),
  });

  beforeAll(async () => {
    h = await bootExtensionAuth();
    apiKey = (await createTestApiKey(h.db, h.publisher.userId, h.tenant)).api_key;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => { await h?.db.destroy(); });

  it('T001: returns HTTP 409 and stable duplicate-version code when version already exists', async () => {
    vi.spyOn(extBundleActions, 'extFinalizeUpload').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '1.2.3' })
    );

    const res = await POST(finalizeRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body?.success).toBe(false);
    expect(body?.error?.code).toBe(DUPLICATE_EXTENSION_VERSION_CODE);
  });

  it('T002: duplicate-version payload includes user-friendly message with conflicting version value', async () => {
    vi.spyOn(extBundleActions, 'extFinalizeUpload').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '9.9.9' })
    );

    const res = await POST(finalizeRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(String(body?.error?.message ?? '')).toContain('9.9.9');
    expect(String(body?.error?.message ?? '')).toContain('already exists');
  });

  it('T008: HTTP route uses the same duplicate payload envelope shape as server action result mode', async () => {
    vi.spyOn(extBundleActions, 'extFinalizeUpload').mockRejectedValue(
      new DuplicateExtensionVersionError({ extensionId: 'ext-1', version: '3.0.0' })
    );

    const res = await POST(finalizeRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      success: false,
      error: {
        message: 'Version "3.0.0" already exists for this extension. Publish a new version and try again.',
        code: DUPLICATE_EXTENSION_VERSION_CODE,
      },
    });
  });

  it('does not report a refusal returned by the action layer as a published bundle', async () => {
    vi.spyOn(extBundleActions, 'extFinalizeUpload').mockResolvedValue({ actionError: 'Workspace is read-only' } as any);

    expect((await POST(finalizeRequest())).status).toBe(500);
  });
});
