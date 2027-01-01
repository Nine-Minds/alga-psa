/** @vitest-environment jsdom */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import InstallerPanel from '../InstallerPanel';

const mockExtUploadProxy = vi.fn(async () => ({
  filename: 'bundle.tar.zst',
  size: 12,
  upload: { key: 'sha256/staging/test', strategy: 'staging' as const },
}));

const mockExtGetUploadLimit = vi.fn(async () => ({ maxBytes: 26 * 1024 * 1024 }));

const mockExtFinalizeUpload = vi.fn();
const mockInstall = vi.fn();

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('@ee/__tests__/utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/extensions', 'de');
});

vi.mock('@ee/lib/actions/extBundleActions', () => ({
  extUploadProxy: (...args: any[]) => mockExtUploadProxy(...args),
  extGetUploadLimit: (...args: any[]) => mockExtGetUploadLimit(...args),
  extFinalizeUpload: (...args: any[]) => mockExtFinalizeUpload(...args),
  extAbortUpload: vi.fn(async () => ({ status: 'deleted' })),
}));

vi.mock('@ee/lib/actions/extRegistryV2Actions', () => ({
  installExtensionForCurrentTenantV2: (...args: any[]) => mockInstall(...args),
}));

const SERVER_TEXT = 'English text from the server';
const refusal = (code: string, details?: unknown) => ({ success: false, error: { code, message: SERVER_TEXT, details } });
const finalized = {
  success: true,
  data: {
    extension: { id: 'ext-1', name: 'Widgets' }, version: { id: 'v1', version: '1.2.3' }, contentHash: 'hash', canonicalKey: 'key',
  },
};

const finalizeRefusals: Array<[string, unknown, string]> = [
  ['EXTENSION_VERSION_ALREADY_EXISTS', { version: '1.2.3' }, 'Version „1.2.3“ dieser Erweiterung existiert bereits.'],
  ['EXTENSION_ENTRY_UNASSIGNED', undefined, 'Diese Erweiterung ist Ihrem Arbeitsbereich nicht zugewiesen.'],
  ['EXTENSION_PUBLISHER_REQUIRED', undefined, 'Geben Sie im Manifest einen Herausgeber an'],
];
const installRefusals: Array<[string, string]> = [
  ['EXTENSION_BUNDLE_NOT_AVAILABLE', 'keine Kopie des Bundles für diese Version'],
  ['EXTENSION_BUNDLE_CHECK_FAILED', 'im Speicher nicht geprüft werden konnte'],
];

function uploadBundle() {
  render(<InstallerPanel />);
  const file = new File([new Uint8Array([1, 2, 3])], 'bundle.tar.zst', { type: 'application/octet-stream' });
  fireEvent.change(screen.getByLabelText(/Erweiterungs-Bundle/), { target: { files: [file] } });
  fireEvent.click(document.getElementById('installer-install-btn')!);
}

const SIGNATURE_TEXT = '{"v":1}';

async function uploadSignedBundle() {
  render(<InstallerPanel />);
  const file = new File([new Uint8Array([1, 2, 3])], 'bundle.tar.zst', { type: 'application/octet-stream' });
  const signature = new File([SIGNATURE_TEXT], 'bundle.tar.zst.SIGNATURE');
  // jsdom's File has no text().
  Object.defineProperty(signature, 'text', { value: async () => SIGNATURE_TEXT });
  fireEvent.change(screen.getByLabelText(/Erweiterungs-Bundle/), { target: { files: [file] } });
  fireEvent.change(document.getElementById('installer-signature-input')!, { target: { files: [signature] } });
  fireEvent.click(document.getElementById('installer-install-btn')!);
}

async function expectMessage(text: string) {
  expect(await screen.findByText((content) => content.includes(text))).toBeInTheDocument();
  expect(screen.queryByText(SERVER_TEXT)).not.toBeInTheDocument();
  expect(screen.queryByText('Erweiterung installiert')).not.toBeInTheDocument();
}

beforeEach(() => {
  cleanup();
  mockExtFinalizeUpload.mockReset().mockResolvedValue(finalized);
  mockInstall.mockReset().mockResolvedValue({ success: true });
});

describe.each([
  ['upload', async () => uploadBundle()],
  ['upload with a signature file', uploadSignedBundle],
])('InstallerPanel refusals in the user\'s language: %s', (_label, run) => {
  it.each(finalizeRefusals)('explains %s and installs nothing', async (code, details, text) => {
    mockExtFinalizeUpload.mockResolvedValue(refusal(code, details));
    await run();
    await expectMessage(text);
    expect(mockInstall).not.toHaveBeenCalled();
  });

  it.each(installRefusals)('explains %s after the upload', async (code, text) => {
    mockInstall.mockResolvedValue({ success: false, code, message: SERVER_TEXT });
    await run();
    await expectMessage(text);
  });

  it('confirms an install', async () => {
    await run();
    expect(await screen.findByText('Erweiterung installiert')).toBeInTheDocument();
  });
});

describe('InstallerPanel finalize input', () => {
  it('sends the signature file text with the bundle', async () => {
    await uploadSignedBundle();
    await screen.findByText('Erweiterung installiert');
    expect(mockExtFinalizeUpload).toHaveBeenCalledWith(expect.objectContaining({ signature: { text: SIGNATURE_TEXT } }));
  });

  it('offers no way to supply a manifest when the bundle has none', async () => {
    mockExtFinalizeUpload.mockResolvedValue(refusal('MANIFEST_NOT_FOUND'));
    uploadBundle();
    await screen.findByText(SERVER_TEXT);
    expect(document.querySelector('textarea')).toBeNull();
    expect(mockExtFinalizeUpload).toHaveBeenCalledTimes(1);
    expect(mockExtFinalizeUpload.mock.calls[0][0]).not.toHaveProperty('manifestJson');
  });
});
