/**
 * Pure three-way comparison of one opportunity: what both sides last agreed on
 * (`base`), what AlgaPSA holds and what Salesbuildr holds. It decides, per
 * item, whether to write, to read, or to ask the admin. The worker runs it to
 * push, the web app runs it again under a row lock to pull, and the screen asks
 * it which choices are possible, so all three always agree.
 *
 * Stages are compared as Salesbuildr stage ids. A stage without a counterpart
 * in the settings is unknown: it is neither synced nor a conflict.
 */
import { toMinorUnits } from '@alga-psa/core/formatters';
import type { IOpportunity } from '@alga-psa/types';
import type { SalesbuildrOpportunityDto } from './client';
import {
  SALESBUILDR_OPEN_STAGES,
  SALESBUILDR_OPPORTUNITY_ITEMS,
  type SalesbuildrConflictChoice,
  type SalesbuildrLinkMetadata,
  type SalesbuildrOpenStage,
  type SalesbuildrOpportunityCode,
  type SalesbuildrOpportunityItem,
  type SalesbuildrOpportunitySettings,
  type SalesbuildrOpportunitySide,
} from './contracts';
import { payloadHash } from './payloads';

/** What is stored of a Salesbuildr opportunity. */
export interface OpportunitySnapshot {
  id: string;
  externalIdentifier: string | null;
  name: string | null;
  companyId: string | null;
  contactId: string | null;
  status: 'open' | 'won' | 'lost';
  stageId: string | null;
  stageName: string | null;
  useQuoteTotals: boolean;
  currency: string | null;
  onetimeRevenue: number;
  monthlyRevenue: number;
  expectedCloseDate: string | null;
  /** Salesbuildr's loss reason and details, for the notes of a lost opportunity. */
  lossNotes: string | null;
  deleted: boolean;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** `statusId` decides; the dates are read only when it is not one of the names the spec shows. */
function remoteStatus(source: SalesbuildrOpportunityDto): OpportunitySnapshot['status'] {
  const status = text(source.statusId)?.toLowerCase();
  if (status === 'won' || status === 'lost' || status === 'open' || status === 'active') return status === 'active' ? 'open' : status;
  if (source.lostDate) return 'lost';
  return source.closedAt ? 'won' : 'open';
}

export function reduceOpportunity(source: SalesbuildrOpportunityDto): OpportunitySnapshot {
  const status = remoteStatus(source);
  const reason = text(source.lossReason?.displayValue) ?? text(source.lossReason?.name);
  return {
    id: source.id,
    externalIdentifier: text(source.externalIdentifier),
    name: text(source.name),
    companyId: text(source.companyId),
    contactId: text(source.contactId),
    status,
    stageId: text(source.pipelineStageId) ?? text(source.pipelineStage?.id),
    stageName: text(source.pipelineStage?.name),
    useQuoteTotals: source.useQuoteTotals === true,
    currency: text(source.currency)?.toUpperCase() ?? null,
    onetimeRevenue: Number(source.onetimeRevenue ?? 0) || 0,
    monthlyRevenue: Number(source.monthlyRevenue ?? 0) || 0,
    expectedCloseDate: text(source.expectedCloseDate)?.slice(0, 10) ?? null,
    lossNotes: status === 'lost' ? [reason, text(source.lossReasonDetails)].filter(Boolean).join('\n') || null : null,
    deleted: Boolean(source.deletedAt),
  };
}

export const opportunityHash = (snapshot: OpportunitySnapshot): string => payloadHash(snapshot);

export type AlgaOpportunity = Pick<IOpportunity, 'status' | 'stage' | 'mrr_cents' | 'nrr_cents' | 'hardware_cents' | 'currency_code' | 'values_locked_by_quote'>;

export interface OpportunityPair {
  alga: SalesbuildrOpportunitySide;
  remote: SalesbuildrOpportunitySide & { lossNotes: string | null };
  /** Comparable form of each item on each side. */
  keys: Record<SalesbuildrOpportunityItem, { alga: string; remote: string }>;
  algaQuoteDriven: boolean;
  remoteQuoteDriven: boolean;
}

const UNKNOWN_STAGE = 'open:?';

/** The AlgaPSA stage a Salesbuildr stage stands for: the earliest one mapped to it. */
export function algaStageFor(stageMap: SalesbuildrOpportunitySettings['stageMap'], stageId: string | null): SalesbuildrOpenStage | null {
  return stageId ? SALESBUILDR_OPEN_STAGES.find((stage) => stageMap[stage] === stageId) ?? null : null;
}

export function comparePair(alga: AlgaOpportunity, remote: OpportunitySnapshot, stageMap: SalesbuildrOpportunitySettings['stageMap']): OpportunityPair {
  const currency = remote.currency ?? alga.currency_code;
  const algaSide: SalesbuildrOpportunitySide = {
    status: alga.status, stage: alga.stage, currency: alga.currency_code,
    monthly: Number(alga.mrr_cents), onetime: Number(alga.nrr_cents) + Number(alga.hardware_cents),
  };
  const remoteSide = {
    status: remote.status, stage: remote.stageName ?? remote.stageId, currency,
    monthly: toMinorUnits(remote.monthlyRevenue, 'en-US', currency), onetime: toMinorUnits(remote.onetimeRevenue, 'en-US', currency),
    lossNotes: remote.lossNotes,
  };
  const algaStageId = stageMap[alga.stage as SalesbuildrOpenStage];
  const value = (side: SalesbuildrOpportunitySide) => `${side.monthly}/${side.onetime}`;
  return {
    alga: algaSide,
    remote: remoteSide,
    keys: {
      progress: {
        alga: alga.status !== 'open' ? alga.status : algaStageId ? `open:${algaStageId}` : UNKNOWN_STAGE,
        remote: remote.status !== 'open' ? remote.status : algaStageFor(stageMap, remote.stageId) ? `open:${remote.stageId}` : UNKNOWN_STAGE,
      },
      value: { alga: value(algaSide), remote: value(remoteSide) },
    },
    algaQuoteDriven: Boolean(alga.values_locked_by_quote),
    remoteQuoteDriven: remote.useQuoteTotals,
  };
}

const isOpen = (key: string) => key.startsWith('open:');
export const seenKey = (pair: OpportunityPair, item: SalesbuildrOpportunityItem): string => `${pair.keys[item].alga}|${pair.keys[item].remote}`;

/** Why this side's value cannot be written to the other side, or null when it can. */
export function choiceRefusal(pair: OpportunityPair, item: SalesbuildrOpportunityItem, choice: SalesbuildrConflictChoice): SalesbuildrOpportunityCode | null {
  if (item !== 'progress' || choice === 'leave') return null;
  // Neither side reopens a closed opportunity.
  if (choice === 'salesbuildr') return isOpen(pair.keys.progress.alga) ? null : 'alga_closed';
  return isOpen(pair.keys.progress.alga) && !isOpen(pair.keys.progress.remote) ? 'remote_closed' : null;
}

export interface ItemOutcome {
  /**
   * `none`: nothing to do, or not synced (see `code`); `settle`: record both
   * values as agreed; `push`/`pull`: write to Salesbuildr/AlgaPSA;
   * `conflict`: both moved; `blocked`: one moved, but it cannot be carried over.
   */
  action: 'none' | 'settle' | 'push' | 'pull' | 'conflict' | 'blocked';
  code?: SalesbuildrOpportunityCode;
}

export interface ReconcileOutcome {
  items: Record<SalesbuildrOpportunityItem, ItemOutcome>;
  /** `discarded`: a side moved after the admin chose, so the choice no longer fits. */
  resolution: 'none' | 'used' | 'discarded';
}

export function reconcileOpportunity(pair: OpportunityPair, link: Pick<SalesbuildrLinkMetadata, 'base' | 'blocked' | 'resolution'>): ReconcileOutcome {
  const items = {} as ReconcileOutcome['items'];
  let resolution: ReconcileOutcome['resolution'] = 'none';
  for (const item of SALESBUILDR_OPPORTUNITY_ITEMS) {
    const choice = link.resolution?.choices[item];
    const current = choice !== undefined && link.resolution?.seen[item] === seenKey(pair, item) ? choice : undefined;
    if (choice !== undefined && resolution !== 'discarded') resolution = current ? 'used' : 'discarded';
    items[item] = reconcileItem(pair, item, link, current);
  }
  return { items, resolution };
}

function reconcileItem(
  pair: OpportunityPair, item: SalesbuildrOpportunityItem, link: Pick<SalesbuildrLinkMetadata, 'base' | 'blocked'>, choice: SalesbuildrConflictChoice | undefined,
): ItemOutcome {
  const { alga, remote } = pair.keys[item];
  const base = link.base?.[item];
  const settled = base?.alga === alga && base.remote === remote;

  if (item === 'progress' && isOpen(alga) && isOpen(remote) && (alga === UNKNOWN_STAGE || remote === UNKNOWN_STAGE)) {
    return { action: 'none', code: 'stage_unmapped' };
  }
  if (item === 'value' && pair.alga.currency !== pair.remote.currency) return { action: 'none', code: 'currency_mismatch' };
  if (alga === remote) return { action: settled ? 'none' : 'settle' };

  if (choice === 'leave') return { action: 'settle' };
  if (choice) return carry(pair, item, choice === 'alga' ? 'push' : 'pull');
  const blocked = link.blocked?.[item];
  if (blocked?.seen === seenKey(pair, item)) return { action: 'blocked', code: blocked.code };

  if (item === 'value' && (pair.algaQuoteDriven || pair.remoteQuoteDriven)) {
    // An accepted quote fixes the amounts, so its side wins and nothing is asked.
    if (pair.algaQuoteDriven && pair.remoteQuoteDriven) return { action: 'none', code: 'both_quote_driven' };
    return { action: settled ? 'none' : pair.algaQuoteDriven ? 'push' : 'pull' };
  }

  const moved = (before: string | undefined, now: string) => before !== now && !(now === UNKNOWN_STAGE && before !== undefined && isOpen(before));
  const algaMoved = !base || moved(base.alga, alga);
  const remoteMoved = !base || moved(base.remote, remote);
  if (!algaMoved && !remoteMoved) return { action: 'none' };
  if (algaMoved && remoteMoved) return { action: 'conflict' };
  return carry(pair, item, algaMoved ? 'push' : 'pull');
}

function carry(pair: OpportunityPair, item: SalesbuildrOpportunityItem, action: 'push' | 'pull'): ItemOutcome {
  const code = choiceRefusal(pair, item, action === 'push' ? 'alga' : 'salesbuildr');
  return code ? { action: 'blocked', code } : { action };
}
