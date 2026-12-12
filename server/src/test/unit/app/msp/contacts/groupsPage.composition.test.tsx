import React from 'react';
import { describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

const getAllContactGroupsMock = vi.fn();

function ContactsTabsShellMock() {
  return null;
}

function DirectoryListProvidersMock({ children }: { children: React.ReactNode }) {
  return children;
}

vi.mock('@alga-psa/clients/actions', () => ({
  getAllContactGroups: getAllContactGroupsMock,
}));

vi.mock('@alga-psa/clients', () => ({
  ContactsTabsShell: ContactsTabsShellMock,
}));

vi.mock('server/src/app/msp/_components/DirectoryListProviders', () => ({
  default: DirectoryListProvidersMock,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: vi.fn().mockResolvedValue({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '',
  }),
}));

const { default: ContactGroupsPage } = await import('server/src/app/msp/contacts/groups/page');

describe('MSP contact groups page composition', () => {
  it('mounts the directory drawer providers so member and group quick views render on this route', async () => {
    const groups = [{ group_id: 'group-1', name: 'Accounts Payable' }];
    getAllContactGroupsMock.mockResolvedValue(groups);

    const page = await ContactGroupsPage();
    const shell = page.props.children;

    expect(page.type).toBe(DirectoryListProvidersMock);
    expect(shell.type).toBe(ContactsTabsShellMock);
    expect(shell.props).toEqual({ initialTab: 'groups', initialGroups: groups });
  });
});
