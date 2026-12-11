/**
 * @vitest-environment jsdom
 *
 * A member name in the group members table opens the contact quick view in the
 * shared drawer (stacked over the group quick view) instead of navigating the
 * page underneath it; modifier clicks still open the contact page.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IContactGroupMember } from '@alga-psa/types';
import { ContactGroupMembersTable } from './ContactGroupMembersTable';

const hoisted = vi.hoisted(() => ({
  openContactQuickView: vi.fn(async () => undefined),
}));

vi.mock('../bento/useContactQuickViewDrawer', () => ({
  useContactQuickViewDrawer: () => hoisted.openContactQuickView,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('./ContactGroupMemberPhones', () => ({ ContactGroupMemberPhones: () => null }));
vi.mock('@alga-psa/ui/components/Table', () => {
  const passthrough = ({ children }: any) => <>{children}</>;
  return {
    Table: ({ children, id }: any) => <table id={id}>{children}</table>,
    TableHeader: passthrough,
    TableBody: passthrough,
    TableRow: passthrough,
    TableHead: ({ children }: any) => <th>{children}</th>,
    TableCell: ({ children }: any) => <td>{children}</td>,
  };
});
vi.mock('next/link', () => ({
  default: ({ href, prefetch: _prefetch, children, ...rest }: any) =>
    React.createElement('a', { href, ...rest }, children),
}));

const member: IContactGroupMember = {
  contact_name_id: 'contact-1',
  full_name: 'Jane Doe',
  email: 'jane@example.com',
  phone_numbers: [],
  is_inactive: false,
  added_at: '2026-01-01T00:00:00Z',
};

describe('ContactGroupMembersTable member links', () => {
  beforeEach(() => hoisted.openContactQuickView.mockClear());
  it('opens the contact quick view on a plain click', () => {
    render(<ContactGroupMembersTable id="members" members={[member]} />);
    const link = screen.getByText('Jane Doe');
    const event = fireEvent.click(link);
    expect(event).toBe(false); // default prevented
    expect(hoisted.openContactQuickView).toHaveBeenCalledWith('contact-1');
  });

  it('keeps modifier clicks as real links to the contact page', () => {
    render(<ContactGroupMembersTable id="members" members={[member]} />);
    const link = screen.getByText('Jane Doe');
    const event = fireEvent.click(link, { ctrlKey: true });
    expect(event).toBe(true); // default kept: the browser opens the contact page
    expect(hoisted.openContactQuickView).not.toHaveBeenCalled();
    expect(link).toHaveAttribute('href', '/msp/contacts/contact-1');
  });
});
