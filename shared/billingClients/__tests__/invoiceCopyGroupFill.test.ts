import { describe, expect, it } from 'vitest';
import {
  INVOICE_COPY_RECIPIENT_LIMIT,
  planInvoiceCopyGroupFill,
  type InvoiceCopyGroupMember,
} from '../invoiceCopyRecipientRules';

const member = (id: string, change: Partial<InvoiceCopyGroupMember> = {}): InvoiceCopyGroupMember => ({
  contact_name_id: id, full_name: id, email: `${id}@example.com`, is_inactive: false, ...change,
});
const contactRow = (id: string, email: string | null = `${id}@example.com`) => ({ contactNameId: id, email });
const addressRow = (email: string) => ({ contactNameId: null, email });
const addressRows = (count: number) => Array.from({ length: count }, (_, index) => addressRow(`typed${index}@example.com`));

describe('planInvoiceCopyGroupFill', () => {
  it('adds every eligible member, in the order of the group', () => {
    const members = [member('ana'), member('bo'), member('cy')];
    expect(planInvoiceCopyGroupFill([], members)).toEqual({ fits: true, add: members, alreadyListed: 0, leftOut: 0 });
  });

  it('does not repeat somebody who is listed at another of their addresses, or without one', () => {
    const listed = [contactRow('ana', 'ana.billing@example.com'), contactRow('bo', null)];
    expect(planInvoiceCopyGroupFill(listed, [member('ana'), member('bo')]))
      .toEqual({ fits: true, add: [], alreadyListed: 2, leftOut: 0 });
  });

  it('counts a typed address as the member it belongs to, whatever its case', () => {
    expect(planInvoiceCopyGroupFill([addressRow('ANA@Example.com')], [member('ana'), member('bo')]))
      .toEqual({ fits: true, add: [member('bo')], alreadyListed: 1, leftOut: 0 });
  });

  it('gives two members who share an address one row', () => {
    const members = [member('ana', { email: 'office@example.com' }), member('bo', { email: 'Office@example.com' })];
    expect(planInvoiceCopyGroupFill([], members)).toEqual({ fits: true, add: [members[0]], alreadyListed: 1, leftOut: 0 });
  });

  it('adds a member of two groups once', () => {
    const first = planInvoiceCopyGroupFill([], [member('ana'), member('bo')]);
    const listed = first.fits ? first.add.map((added) => contactRow(added.contact_name_id, added.email)) : [];
    expect(planInvoiceCopyGroupFill(listed, [member('bo'), member('cy')]))
      .toEqual({ fits: true, add: [member('cy')], alreadyListed: 1, leftOut: 0 });
  });

  it('leaves out and counts inactive members and those without a valid email', () => {
    const members = [
      member('ana'), member('gone', { is_inactive: true }), member('none', { email: null }),
      member('blank', { email: ' ' }), member('bad', { email: 'nope' }),
    ];
    expect(planInvoiceCopyGroupFill([], members)).toEqual({ fits: true, add: [member('ana')], alreadyListed: 0, leftOut: 4 });
  });

  it('fills the list to the limit, and adds nobody when one person is too many', () => {
    const listed = addressRows(INVOICE_COPY_RECIPIENT_LIMIT - 2);
    const two = [member('ana'), member('bo')];
    expect(planInvoiceCopyGroupFill(listed, two)).toMatchObject({ fits: true, add: two });
    const tooMany = planInvoiceCopyGroupFill(listed, [...two, member('cy'), member('gone', { is_inactive: true })]);
    expect(tooMany).toEqual({ fits: false, wouldAdd: 3, free: 2, alreadyListed: 0, leftOut: 1 });
  });
});
