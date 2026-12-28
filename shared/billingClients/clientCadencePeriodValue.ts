import type { BillingCycleType, ISO8601String } from '@alga-psa/types';
import type { BillingCycleAnchorSettingsInput } from './billingCycleAnchors';

export type PreviewClientCadenceChangeInput = {
  clientId: string;
  billingCycle: BillingCycleType;
  anchor?: BillingCycleAnchorSettingsInput;
};

export type RecurringPeriodValue = {
  frequency: BillingCycleType | null;
  periodCents: number | null;
  monthlyCents: number | null;
};

export type ClientCadenceLineValue = {
  contractId: string;
  contractName: string;
  lineId: string;
  lineName: string;
  assignmentId: string | null;
  cadenceOwner: 'client' | 'contract';
  affected: boolean;
  currencyCode: string | null;
  current: RecurringPeriodValue;
  proposed: RecurringPeriodValue;
  requiresAcknowledgement: boolean;
  prepaidBlock: { blockMinutes: number; rolloverPeriods: number } | null;
  transitions: Array<{ start: ISO8601String; end: ISO8601String; periodCents: number | null }>;
};
