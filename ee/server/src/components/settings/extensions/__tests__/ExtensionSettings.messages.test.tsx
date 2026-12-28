/** @vitest-environment jsdom */

import React from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  hasPermission: vi.fn(async () => true),
  saveConfig: vi.fn(async () => undefined),
  saveSecrets: vi.fn(async () => undefined),
}));

vi.mock('react-hot-toast', () => ({ toast: mocks.toast }));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'ext-1' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('@ee/__tests__/utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/extensions', 'de');
});

// The three write actions and the translation of their result are real; the session and the storage are not.
vi.mock('@alga-psa/auth', async () => {
  const { localizeActionError } = await import('../../../../../../../packages/auth/src/lib/localizeActionError');
  return {
    hasPermission: mocks.hasPermission,
    withAuth: (action: any) => async (...args: any[]) =>
      localizeActionError(await action({ user_id: 'u1', user_type: 'internal' }, { tenant: 't1' }, ...args)),
  };
});
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: {}, tenant: 't1' }) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@alga-psa/db/tenant', () => ({ getConnection: vi.fn() }));
vi.mock('@ee/lib/extensions/registry', () => ({ ExtensionRegistry: vi.fn() }));
vi.mock('@ee/lib/extensions/storage/storageService', () => ({ ExtensionStorageService: vi.fn() }));
vi.mock('@ee/lib/extensions/endpoints', () => ({ listOrMaterializeEndpointsForVersion: vi.fn() }));
vi.mock('@ee/lib/actions/extRegistryV2Actions', () => ({ toggleExtensionV2: vi.fn(), uninstallExtensionV2: vi.fn() }));
vi.mock('@ee/lib/extensions/installConfig', () => ({
  getInstallConfig: async () => ({ installId: 'i1', config: {}, providers: [], secretEnvelope: {} }),
  upsertInstallConfigRecord: mocks.saveConfig,
  upsertInstallSecretsRecord: mocks.saveSecrets,
  deleteInstallSecretsRecord: vi.fn(),
}));
vi.mock('@ee/lib/actions/extensionScheduleActions', () => ({
  listExtensionSchedules: async () => [],
  getDefaultScheduleTimezone: async () => 'UTC',
  createExtensionSchedule: vi.fn(),
  deleteExtensionSchedule: vi.fn(),
  runExtensionScheduleNow: vi.fn(),
  updateExtensionSchedule: vi.fn(),
}));
vi.mock('@ee/lib/actions/extensionActions', async (original: any) => ({
  ...(await original()),
  fetchExtensionById: async () => ({
    id: 'ext-1',
    name: 'Widgets',
    manifest: {
      settings: [
        { key: 'color', type: 'string', label: 'Color' },
        { key: 'token', type: 'string', label: 'Token', encrypted: true },
      ],
    },
  }),
  getExtensionSettings: async () => ({ color: 'blue' }),
  getExtensionSecretsMetadata: async () => ({ installId: 'i1', hasEnvelope: true }),
  getExtensionApiEndpoints: async () => [],
}));

import { registerServerLocaleResolver } from '@alga-psa/ui/lib/i18n/serverOnly';
import ExtensionSettings from '../ExtensionSettings';

(globalThis as any).React = React;

async function editAndSave(label: string) {
  render(<ExtensionSettings />);
  fireEvent.change(await screen.findByLabelText(label), { target: { value: 'new' } });
  fireEvent.click(document.getElementById('save-settings-button')!);
}

beforeAll(() => registerServerLocaleResolver(async () => 'de'));
afterAll(() => registerServerLocaleResolver(null));
beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.hasPermission.mockResolvedValue(true);
});

describe('ExtensionSettings messages in the user\'s language', () => {
  it.each([['save', 'Color'], ['secrets update', 'Token']])('says a refused %s is a permission problem', async (_name, label) => {
    mocks.hasPermission.mockResolvedValue(false);
    await editAndSave(label);

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Unzureichende Berechtigungen'));
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.saveConfig).not.toHaveBeenCalled();
    expect(mocks.saveSecrets).not.toHaveBeenCalled();
  });

  it.each([
    ['save', 'Color', 'Erweiterungseinstellungen erfolgreich gespeichert.'],
    ['secrets update', 'Token', 'Erweiterungsgeheimnisse aktualisiert.'],
  ])('confirms a successful %s', async (_name, label, message) => {
    await editAndSave(label);

    await waitFor(() => expect(mocks.toast.success.mock.calls).toEqual([[message]]));
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('reports a save that failed in storage', async () => {
    mocks.saveConfig.mockRejectedValueOnce(new Error('connection lost'));
    await editAndSave('Color');

    await waitFor(() => expect(mocks.toast.error.mock.calls).toEqual([['Erweiterungseinstellungen konnten nicht gespeichert werden.']]));
  });

  it('says a refused reset is a permission problem', async () => {
    mocks.hasPermission.mockResolvedValue(false);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ExtensionSettings />);
    await screen.findByLabelText('Color');
    fireEvent.click(document.getElementById('reset-to-defaults-button')!);

    await waitFor(() => expect(mocks.toast.error.mock.calls).toEqual([['Unzureichende Berechtigungen']]));
  });
});
