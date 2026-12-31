import { describe, expect, it } from 'vitest';
import type { SalesbuildrOpportunityDto } from '../src/lib/client';
import type { SalesbuildrConflictChoice, SalesbuildrLinkMetadata, SalesbuildrOpportunityItem } from '../src/lib/contracts';
import {
  algaStageFor, choiceRefusal, comparePair, opportunityHash, reconcileOpportunity, reduceOpportunity, seenKey, type AlgaOpportunity,
} from '../src/lib/opportunityReconcile';
import { parkedState } from '../src/lib/opportunitySync';

const MAP = { qualified: 'S1', assessment: 'S1', proposed: 'S2' };
const alga = (patch: Partial<AlgaOpportunity> = {}): AlgaOpportunity => ({
  status: 'open', stage: 'qualified', mrr_cents: 10000, nrr_cents: 20000, hardware_cents: 5000, currency_code: 'USD', values_locked_by_quote: null, ...patch,
} as AlgaOpportunity);
const dto = (patch: Record<string, unknown> = {}) => ({
  id: 'o1', name: 'Office', statusId: 'open', pipelineStageId: 'S1', pipelineStage: { id: 'S1', name: 'Discovery' }, currency: 'usd',
  monthlyRevenue: 100, onetimeRevenue: 250, useQuoteTotals: false, ...patch,
}) as unknown as SalesbuildrOpportunityDto;
const pairOf = (a: Partial<AlgaOpportunity> = {}, r: Record<string, unknown> = {}) => comparePair(alga(a), reduceOpportunity(dto(r)), MAP);
const BASE: SalesbuildrLinkMetadata['base'] = { progress: { alga: 'open:S1', remote: 'open:S1' }, value: { alga: '10000/25000', remote: '10000/25000' } };
const actions = (a: Partial<AlgaOpportunity>, r: Record<string, unknown>, link: Partial<SalesbuildrLinkMetadata> = { base: BASE }) => {
  const { items } = reconcileOpportunity(pairOf(a, r), link);
  return [items.progress, items.value].map(({ action, code }) => (code ? `${action}:${code}` : action));
};

describe('reading a Salesbuildr opportunity', () => {
  it('takes won and lost from the status, else from the dates', () => {
    const status = (patch: Record<string, unknown>) => reduceOpportunity(dto(patch)).status;
    expect([status({ statusId: 'won' }), status({ statusId: 'LOST' }), status({ statusId: 'active' })]).toEqual(['won', 'lost', 'open']);
    expect([status({ statusId: '7', lostDate: '2026-12-01' }), status({ statusId: '7', closedAt: '2026-12-01' }), status({ statusId: '7' })]).toEqual(['lost', 'won', 'open']);
    // A reopened deal can keep an old date.
    expect(status({ statusId: 'open', closedAt: '2026-12-01' })).toBe('open');
  });

  it('keeps the loss reason for the notes, only when lost', () => {
    const loss = { lossReason: { name: 'price', displayValue: 'Too expensive' }, lossReasonDetails: 'By 10%' };
    expect(reduceOpportunity(dto({ statusId: 'lost', ...loss })).lossNotes).toBe('Too expensive\nBy 10%');
    expect(reduceOpportunity(dto(loss)).lossNotes).toBeNull();
  });

  it('hashes only what is used', () => {
    expect(opportunityHash(reduceOpportunity(dto({ updatedAt: 'a' })))).toBe(opportunityHash(reduceOpportunity(dto({ updatedAt: 'b' }))));
  });

  it('maps a shared Salesbuildr stage to the earliest AlgaPSA stage', () => {
    expect([algaStageFor(MAP, 'S1'), algaStageFor(MAP, 'S9'), algaStageFor(MAP, null)]).toEqual(['qualified', null, null]);
  });
});

describe('what each change does', () => {
  it('nothing changed: nothing', () => expect(actions({}, {})).toEqual(['none', 'none']));
  it('one side changed: carried over', () => {
    expect(actions({ stage: 'proposed', mrr_cents: 1 }, {})).toEqual(['push', 'push']);
    expect(actions({}, { pipelineStageId: 'S2', monthlyRevenue: 5 })).toEqual(['pull', 'pull']);
    expect(actions({}, { statusId: 'won' })).toEqual(['pull', 'none']);
    expect(actions({ status: 'lost' }, {})).toEqual(['push', 'none']);
  });
  it('different items on each side: both carried over', () => {
    expect(actions({ stage: 'proposed' }, { onetimeRevenue: 9 })).toEqual(['push', 'pull']);
  });
  it('both changed to the same: agreed without a write', () => {
    expect(actions({ stage: 'proposed', mrr_cents: 500 }, { pipelineStageId: 'S2', monthlyRevenue: 5 })).toEqual(['settle', 'settle']);
  });
  it('both changed the same item differently: a conflict', () => {
    expect(actions({ stage: 'proposed', mrr_cents: 1 }, { statusId: 'lost', monthlyRevenue: 5 })).toEqual(['conflict', 'conflict']);
    expect(actions({ status: 'won' }, { statusId: 'lost' })).toEqual(['conflict', 'none']);
  });
  it('first link: agreed when equal, a conflict when not', () => {
    expect(actions({}, {}, {})).toEqual(['settle', 'settle']);
    expect(actions({ stage: 'proposed' }, { monthlyRevenue: 5 }, {})).toEqual(['conflict', 'conflict']);
  });
  it('AlgaPSA moving between two stages that are one in Salesbuildr is no change', () => {
    expect(actions({ stage: 'assessment' }, {})).toEqual(['none', 'none']);
  });
  it('a closed opportunity is never reopened', () => {
    const closed = { ...BASE, progress: { alga: 'won', remote: 'won' } };
    expect(actions({ status: 'won' }, {}, { base: closed })).toEqual(['blocked:alga_closed', 'none']);
    expect(actions({}, { statusId: 'won' }, { base: closed })).toEqual(['blocked:remote_closed', 'none']);
  });
  it('skips an unmapped stage and says so', () => {
    expect(actions({ stage: 'verbal' }, {})[0]).toBe('none:stage_unmapped');
    expect(actions({}, { pipelineStageId: 'S9' })[0]).toBe('none:stage_unmapped');
    // Closing still counts, whatever the stages were.
    expect(actions({ stage: 'verbal', status: 'won' }, {})[0]).toBe('push');
    expect(actions({ stage: 'verbal' }, { statusId: 'won' })[0]).toBe('pull');
  });
  it('skips amounts in different currencies', () => expect(actions({ mrr_cents: 1 }, { currency: 'EUR' })[1]).toBe('none:currency_mismatch'));
});

describe('amounts an accepted quote fixes', () => {
  const locked = { values_locked_by_quote: true };
  it('win over the other side and never ask', () => {
    expect(actions({ ...locked, mrr_cents: 1 }, { monthlyRevenue: 5 })[1]).toBe('push');
    expect(actions({ mrr_cents: 1 }, { monthlyRevenue: 5, useQuoteTotals: true })[1]).toBe('pull');
    expect(actions(locked, { monthlyRevenue: 5 }, {})[1]).toBe('push');
  });
  it('on both sides are left alone', () => expect(actions({ ...locked, mrr_cents: 1 }, { useQuoteTotals: true })[1]).toBe('none:both_quote_driven'));
});

describe('the admin\'s choice', () => {
  const a = { stage: 'proposed', mrr_cents: 1 } as Partial<AlgaOpportunity>;
  const r = { statusId: 'lost', monthlyRevenue: 5 };
  const link = (choices: Partial<Record<SalesbuildrOpportunityItem, SalesbuildrConflictChoice>>, seenOf = pairOf(a, r)): Partial<SalesbuildrLinkMetadata> => ({
    base: BASE,
    resolution: { choices, seen: { progress: seenKey(seenOf, 'progress'), value: seenKey(seenOf, 'value') }, by: 'u', at: 'now' },
  });

  it('is carried out per item', () => {
    expect(reconcileOpportunity(pairOf(a, r), link({ progress: 'salesbuildr', value: 'alga' })))
      .toEqual({ resolution: 'used', items: { progress: { action: 'pull' }, value: { action: 'push' } } });
    expect(actions(a, r, link({ progress: 'leave', value: 'salesbuildr' }))).toEqual(['settle', 'pull']);
  });
  it('to leave both is not asked again until a side moves, and then that change counts', () => {
    const { progress, value } = pairOf(a, r).keys;
    const left = { base: { progress, value } };
    expect(actions(a, r, left)).toEqual(['none', 'none']);
    expect(actions(a, { ...r, monthlyRevenue: 7 }, left)).toEqual(['none', 'pull']);
  });
  it('is dropped when a side moved after it was made', () => {
    const outcome = reconcileOpportunity(pairOf(a, { ...r, monthlyRevenue: 7 }), link({ value: 'alga' }));
    expect(outcome).toMatchObject({ resolution: 'discarded', items: { value: { action: 'conflict' } } });
  });
  it('cannot reopen a closed side', () => {
    const wonLost = pairOf({ status: 'won' }, { statusId: 'lost' });
    expect([choiceRefusal(wonLost, 'progress', 'alga'), choiceRefusal(wonLost, 'progress', 'salesbuildr'), choiceRefusal(wonLost, 'progress', 'leave')])
      .toEqual([null, 'alga_closed', null]);
    expect(choiceRefusal(pairOf({}, { statusId: 'lost' }), 'progress', 'alga')).toBe('remote_closed');
    expect(actions(a, r, link({ progress: 'alga' }))[0]).toBe('blocked:remote_closed');
  });
  it('is asked for again only when a refused change moves', () => {
    const pair = pairOf({}, { statusId: 'won' });
    const blocked = { base: BASE, blocked: { progress: { code: 'close_gate' as const, at: 'now', seen: seenKey(pair, 'progress') } } };
    expect(actions({}, { statusId: 'won' }, blocked)[0]).toBe('blocked:close_gate');
    expect(actions({ stage: 'proposed' }, { statusId: 'won' }, blocked)[0]).toBe('conflict');
  });
});

describe('what the link records', () => {
  const pair = pairOf({ mrr_cents: 1 }, { monthlyRevenue: 5, pipelineStageId: 'S2' });
  it('holds both sides of a conflict and keeps its first date', () => {
    const state = parkedState(pair, reconcileOpportunity(pair, { base: BASE }), { base: BASE, conflict: { items: ['value'], at: 'first', alga: pair.alga, remote: pair.remote, remoteFetchedAt: 'x' } }, 'later', 'read');
    expect(state).toMatchObject({ status: 'conflict', issue: null, patch: { blocked: null, conflict: { items: ['value'], at: 'first', remoteFetchedAt: 'read', alga: { monthly: 1 }, remote: { monthly: 500 } } } });
    expect(state.patch.conflict).not.toHaveProperty('changedAgain');
  });
  it('says when a choice was dropped', () => {
    const outcome = { ...reconcileOpportunity(pair, { base: BASE }), resolution: 'discarded' as const };
    expect(parkedState(pair, outcome, { base: BASE }, 'at', 'read').patch.conflict).toMatchObject({ changedAgain: true });
  });
  it('is settled when nothing is open', () => {
    const same = pairOf();
    expect(parkedState(same, reconcileOpportunity(same, {}), {}, 'at', 'read'))
      .toEqual({ status: 'synced', issue: null, patch: { conflict: null, blocked: null, base: { progress: same.keys.progress, value: same.keys.value } } });
  });
});
