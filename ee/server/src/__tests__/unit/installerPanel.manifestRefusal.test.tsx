// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  extGetUploadLimit: vi.fn(async () => ({ maxBytes: 1024 })),
  extUploadProxy: vi.fn(async () => ({ upload: { stagingId: 'staging-1' } })),
  extFinalizeUpload: vi.fn(),
  extAbortUpload: vi.fn(),
}));
vi.mock('../../lib/actions/extBundleActions', () => actions);
vi.mock('../../lib/actions/extRegistryV2Actions', () => ({ installExtensionForCurrentTenantV2: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatNumber: String }) };
});

import InstallerPanel from '../../components/settings/extensions/InstallerPanel';

async function installAndRefuse(code: string, message: string) {
  actions.extFinalizeUpload.mockResolvedValue({ success: false, error: { code, message } });
  const view = render(<InstallerPanel />);
  fireEvent.change(view.container.querySelector('#installer-bundle-input')!, {
    target: { files: [new File(['bundle'], 'bundle.tar.zst')] },
  });
  fireEvent.click(view.container.querySelector('#installer-install-btn')!);
  await screen.findByText(message);
  return view.container;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('installer manifest refusals', () => {
  it('shows a failed extraction without offering manual manifest entry', async () => {
    const container = await installAndRefuse('MANIFEST_EXTRACTION_FAILED', 'Could not safely extract bundle manifest');
    expect(container.querySelector('#installer-manifest-json-fallback')).toBeNull();
    expect(container.querySelector('#installer-finalize-btn')).toBeNull();
    expect(screen.queryByText('installer.manifestExtractFailed')).toBeNull();
    expect(container.querySelector('#installer-install-btn')).not.toBeNull();
  });

  it.each(['MANIFEST_NOT_FOUND', 'INVALID_MANIFEST'])('still offers manual manifest entry for %s', async (code) => {
    const container = await installAndRefuse(code, `refused: ${code}`);
    expect(container.querySelector('#installer-manifest-json-fallback')).not.toBeNull();
    expect(container.querySelector('#installer-finalize-btn')).not.toBeNull();
  });
});
