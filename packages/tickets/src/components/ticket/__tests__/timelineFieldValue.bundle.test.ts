import { describe, expect, it } from 'vitest';
import { bundleMembershipWording } from '../timelineFieldValue';

describe('bundleMembershipWording', () => {
  it('reads a bundle move by ticket number, never an id', () => {
    expect(bundleMembershipWording({ master_ticket_id: { old: null, new: 'id-2', newLabel: 'T-2' } }, {}))
      .toEqual({ kind: 'joined', to: 'T-2' });
    expect(bundleMembershipWording({ master_ticket_id: { old: 'id-1', new: null, oldLabel: 'T-1' } }, {}))
      .toEqual({ kind: 'left', from: 'T-1' });
    expect(bundleMembershipWording({ master_ticket_id: { old: 'id-1', new: null, oldLabel: 'T-1' } }, { bundle_role: 'promoted' }))
      .toEqual({ kind: 'promoted', from: 'T-1' });
    expect(bundleMembershipWording({ master_ticket_id: { old: 'id-1', new: 'id-2', oldLabel: 'T-1', newLabel: 'T-2' } }, {}))
      .toEqual({ kind: 'changed', from: 'T-1', to: 'T-2' });
  });

  it('is null when the entry does not move the ticket in a bundle', () => {
    expect(bundleMembershipWording({ status_id: { old: 'a', new: 'b' } }, {})).toBeNull();
    expect(bundleMembershipWording(undefined, undefined)).toBeNull();
  });

  it('falls back to null labels (callers print a generic phrase) when a ticket number is missing', () => {
    expect(bundleMembershipWording({ master_ticket_id: { old: null, new: 'id-2' } }, {})).toEqual({ kind: 'joined', to: null });
  });
});
