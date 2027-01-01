import { builtWorkflowPayload, type BuiltWorkflowPayload } from '@alga-psa/event-schemas';

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z])/g, (_, c) => String(c).toUpperCase());
}

function snakeToCamelPath(value: string): string {
  return value
    .split('.')
    .map((segment) => snakeToCamel(segment))
    .join('.');
}

function normalizeChangeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function areValuesEqual(a: unknown, b: unknown): boolean {
  const na = normalizeChangeValue(a);
  const nb = normalizeChangeValue(b);
  if (na === nb) return true;
  if (typeof na !== 'object' || na === null) return false;
  if (typeof nb !== 'object' || nb === null) return false;

  try {
    return JSON.stringify(na) === JSON.stringify(nb);
  } catch {
    return false;
  }
}

function getValueAtPath(root: unknown, path: string): unknown {
  if (!root || typeof root !== 'object') return undefined;
  const parts = path.split('.').filter(Boolean);
  let current: any = root;
  for (const part of parts) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

export function computeAssetWarrantyExpiring(params: {
  now: string | Date;
  previousExpiresAt?: string | Date | null;
  newExpiresAt?: string | Date | null;
  windowDays?: number;
}): { expiresAt: string; daysUntilExpiry: number } | null {
  const windowDays = params.windowDays ?? 30;
  if (windowDays <= 0) return null;

  const now = toDate(params.now);
  const nextExpiresAt = toDate(params.newExpiresAt);
  if (!now || !nextExpiresAt) return null;

  const previousExpiresAt = toDate(params.previousExpiresAt);
  const msPerDay = 24 * 60 * 60 * 1000;
  const diffMs = nextExpiresAt.getTime() - now.getTime();
  if (diffMs < 0) return null;

  const daysUntilExpiry = Math.max(0, Math.ceil(diffMs / msPerDay));
  if (daysUntilExpiry > windowDays) return null;

  if (previousExpiresAt) {
    const previousDiffMs = previousExpiresAt.getTime() - now.getTime();
    const previousDaysUntilExpiry = Math.ceil(previousDiffMs / msPerDay);
    if (previousDaysUntilExpiry <= windowDays && previousDaysUntilExpiry >= 0) return null;
  }

  return {
    expiresAt: nextExpiresAt.toISOString(),
    daysUntilExpiry,
  };
}

export function buildAssetCreatedPayload(params: {
  assetId: string;
  clientId?: string;
  createdByUserId?: string;
  createdAt?: Date | string;
  assetType?: string;
  serialNumber?: string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_CREATED'> {
  return builtWorkflowPayload('ASSET_CREATED', {
    assetId: params.assetId,
    ...(params.clientId ? { clientId: params.clientId } : {}),
    ...(params.createdByUserId ? { createdByUserId: params.createdByUserId } : {}),
    ...(params.createdAt ? { createdAt: normalizeChangeValue(params.createdAt) } : {}),
    ...(params.assetType ? { assetType: params.assetType } : {}),
    ...(params.serialNumber ? { serialNumber: params.serialNumber } : {}),
  });
}

export function buildAssetUpdatedPayload(params: {
  assetId: string;
  clientId?: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  updatedPaths: string[];
  updatedByUserId?: string;
  updatedAt?: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_UPDATED'> {
  const updatedFields: string[] = [];
  const changes: Record<string, { previous: unknown; new: unknown }> = {};

  for (const path of params.updatedPaths) {
    const previousValue = getValueAtPath(params.before, path);
    const newValue = getValueAtPath(params.after, path);
    if (areValuesEqual(previousValue, newValue)) continue;

    const camelPath = snakeToCamelPath(path);
    updatedFields.push(camelPath);
    changes[camelPath] = {
      previous: normalizeChangeValue(previousValue),
      new: normalizeChangeValue(newValue),
    };
  }

  const resolvedClientId =
    nonEmptyString(params.clientId)
    ?? nonEmptyString(typeof params.after.client_id === 'string' ? params.after.client_id : undefined)
    ?? nonEmptyString(typeof params.before.client_id === 'string' ? params.before.client_id : undefined);

  return builtWorkflowPayload('ASSET_UPDATED', {
    assetId: params.assetId,
    ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
    ...(params.updatedByUserId ? { updatedByUserId: params.updatedByUserId } : {}),
    ...(params.updatedAt ? { updatedAt: normalizeChangeValue(params.updatedAt) } : {}),
    ...(updatedFields.length ? { updatedFields } : {}),
    ...(Object.keys(changes).length ? { changes } : {}),
  });
}

export function buildAssetAssignedPayload(params: {
  assetId: string;
  previousOwnerType?: string;
  previousOwnerId?: string;
  newOwnerType: string;
  newOwnerId: string;
  assignedAt?: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_ASSIGNED'> {
  return builtWorkflowPayload('ASSET_ASSIGNED', {
    assetId: params.assetId,
    ...(params.previousOwnerType ? { previousOwnerType: params.previousOwnerType } : {}),
    ...(params.previousOwnerId ? { previousOwnerId: params.previousOwnerId } : {}),
    newOwnerType: params.newOwnerType,
    newOwnerId: params.newOwnerId,
    ...(params.assignedAt ? { assignedAt: normalizeChangeValue(params.assignedAt) } : {}),
  });
}

export function buildAssetUnassignedPayload(params: {
  assetId: string;
  previousOwnerType: string;
  previousOwnerId: string;
  unassignedAt?: Date | string;
  reason?: string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_UNASSIGNED'> {
  return builtWorkflowPayload('ASSET_UNASSIGNED', {
    assetId: params.assetId,
    previousOwnerType: params.previousOwnerType,
    previousOwnerId: params.previousOwnerId,
    ...(params.unassignedAt ? { unassignedAt: normalizeChangeValue(params.unassignedAt) } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
  });
}

export function buildAssetWarrantyExpiringPayload(params: {
  assetId: string;
  expiresAt: Date | string;
  daysUntilExpiry: number;
  clientId?: string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_WARRANTY_EXPIRING'> {
  return builtWorkflowPayload('ASSET_WARRANTY_EXPIRING', {
    assetId: params.assetId,
    expiresAt: normalizeChangeValue(params.expiresAt),
    daysUntilExpiry: params.daysUntilExpiry,
    ...(params.clientId ? { clientId: params.clientId } : {}),
  });
}


export function buildAssetCustodyChangedPayload(params: {
  assetId: string;
  custodyId: string;
  clientId?: string | null;
  ticketId?: string | null;
  eventType: 'received' | 'moved' | 'handed_off' | 'shipped' | 'returned' | 'sealed' | 'unsealed' | 'updated';
  state: 'in_office' | 'with_vendor' | 'closed';
  purpose: 'repair' | 'warranty_evaluation' | 'loaner_prep' | 'staging';
  nextActionParty: 'msp' | 'client' | 'vendor';
  followUpOn?: string | null;
  locationId?: string | null;
  bin?: string | null;
  holderUserId?: string | null;
  actorUserId?: string | null;
  occurredAt: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_CUSTODY_CHANGED'> {
  return builtWorkflowPayload('ASSET_CUSTODY_CHANGED', {
    assetId: params.assetId,
    custodyId: params.custodyId,
    ...(params.clientId ? { clientId: params.clientId } : {}),
    ...(params.ticketId ? { ticketId: params.ticketId } : {}),
    eventType: params.eventType,
    state: params.state,
    purpose: params.purpose,
    nextActionParty: params.nextActionParty,
    ...(params.followUpOn ? { followUpOn: params.followUpOn } : {}),
    ...(params.locationId ? { locationId: params.locationId } : {}),
    ...(params.bin ? { bin: params.bin } : {}),
    ...(params.holderUserId ? { holderUserId: params.holderUserId } : {}),
    ...(params.actorUserId ? { actorUserId: params.actorUserId } : {}),
    occurredAt: normalizeChangeValue(params.occurredAt),
  });
}

export type CheckoutEventItemKind = 'asset' | 'license' | 'product';
export type CheckoutEventHolderKind = 'contact' | 'user' | 'location' | 'asset' | 'client';
export type CheckoutEventSource =
  | 'manual'
  | 'api'
  | 'rmm'
  | 'bundle'
  | 'import'
  | 'merge'
  | 'system'
  | 'request'
  | 'receiving'
  | 'delivery'
  | 'staging';
export type CheckoutEventAcceptanceState = 'not_required' | 'pending' | 'accepted' | 'declined';
export type CheckoutAcceptanceMethod = 'email_link' | 'portal' | 'msp_marked';

function nonEmptyString(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildAssetCheckedOutPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  expectedCheckinAt?: Date | string | null;
  source: CheckoutEventSource;
  acceptanceState: CheckoutEventAcceptanceState;
  checkedOutAt: Date | string;
  checkedOutByUserId?: string | null;
  note?: string | null;
  transfer?: boolean | null;
  previousCheckoutId?: string | null;
  notifyHolder?: boolean | null;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_CHECKED_OUT'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('ASSET_CHECKED_OUT', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    ...(params.expectedCheckinAt ? { expectedCheckinAt: normalizeChangeValue(params.expectedCheckinAt) } : {}),
    source: params.source,
    acceptanceState: params.acceptanceState,
    checkedOutAt: normalizeChangeValue(params.checkedOutAt),
    ...(params.checkedOutByUserId ? { checkedOutByUserId: params.checkedOutByUserId } : {}),
    ...(params.note != null && params.note !== '' ? { note: params.note } : {}),
    ...(params.transfer != null ? { transfer: params.transfer } : {}),
    ...(params.previousCheckoutId ? { previousCheckoutId: params.previousCheckoutId } : {}),
    ...(params.notifyHolder === true ? { notifyHolder: true } : {}),
  });
}

export function buildAssetCheckedInPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  expectedCheckinAt?: Date | string | null;
  source: CheckoutEventSource;
  acceptanceState: CheckoutEventAcceptanceState;
  checkedInAt: Date | string;
  checkedInByUserId?: string | null;
  note?: string | null;
  status?: string | null;
  previousStatus?: string | null;
  locationId?: string | null;
  transfer?: boolean | null;
  notifyHolder?: boolean | null;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_CHECKED_IN'> {
  const holderName = nonEmptyString(params.holderName);
  const status = nonEmptyString(params.status);
  const previousStatus = nonEmptyString(params.previousStatus);
  return builtWorkflowPayload('ASSET_CHECKED_IN', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    ...(params.expectedCheckinAt ? { expectedCheckinAt: normalizeChangeValue(params.expectedCheckinAt) } : {}),
    source: params.source,
    acceptanceState: params.acceptanceState,
    checkedInAt: normalizeChangeValue(params.checkedInAt),
    ...(params.checkedInByUserId ? { checkedInByUserId: params.checkedInByUserId } : {}),
    ...(params.note != null && params.note !== '' ? { note: params.note } : {}),
    ...(status ? { status } : {}),
    ...(previousStatus ? { previousStatus } : {}),
    ...(params.locationId ? { locationId: params.locationId } : {}),
    ...(params.transfer != null ? { transfer: params.transfer } : {}),
    ...(params.notifyHolder === true ? { notifyHolder: true } : {}),
  });
}

export function buildCheckoutAcceptedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  acceptanceRequestId: string;
  decisionId?: string | null;
  method: CheckoutAcceptanceMethod;
  signerName: string;
  signerEmail?: string | null;
  agreementVersion?: string | null;
  agreementHash?: string | null;
  acceptedAt: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_ACCEPTED'> {
  const signerEmail = nonEmptyString(params.signerEmail);
  const agreementVersion = nonEmptyString(params.agreementVersion);
  const agreementHash = nonEmptyString(params.agreementHash);
  return builtWorkflowPayload('CHECKOUT_ACCEPTED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    holderKind: params.holderKind,
    holderId: params.holderId,
    acceptanceRequestId: params.acceptanceRequestId,
    ...(params.decisionId ? { decisionId: params.decisionId } : {}),
    method: params.method,
    signerName: params.signerName,
    ...(signerEmail ? { signerEmail } : {}),
    ...(agreementVersion ? { agreementVersion } : {}),
    ...(agreementHash ? { agreementHash } : {}),
    acceptedAt: normalizeChangeValue(params.acceptedAt),
  });
}

export function buildCheckoutDeclinedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  acceptanceRequestId: string;
  decisionId?: string | null;
  method: CheckoutAcceptanceMethod;
  signerName?: string | null;
  signerEmail?: string | null;
  comment?: string | null;
  declinedAt: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_DECLINED'> {
  const signerName = nonEmptyString(params.signerName);
  const signerEmail = nonEmptyString(params.signerEmail);
  return builtWorkflowPayload('CHECKOUT_DECLINED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    holderKind: params.holderKind,
    holderId: params.holderId,
    acceptanceRequestId: params.acceptanceRequestId,
    ...(params.decisionId ? { decisionId: params.decisionId } : {}),
    method: params.method,
    ...(signerName ? { signerName } : {}),
    ...(signerEmail ? { signerEmail } : {}),
    ...(params.comment != null && params.comment !== '' ? { comment: params.comment } : {}),
    declinedAt: normalizeChangeValue(params.declinedAt),
  });
}

export function buildCheckoutRequestedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  expectedCheckinAt?: Date | string | null;
  source: CheckoutEventSource;
  acceptanceState: CheckoutEventAcceptanceState;
  requestedByUserId?: string | null;
  requestedAt: Date | string;
  note?: string | null;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_REQUESTED'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('CHECKOUT_REQUESTED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    ...(params.expectedCheckinAt ? { expectedCheckinAt: normalizeChangeValue(params.expectedCheckinAt) } : {}),
    source: params.source,
    acceptanceState: params.acceptanceState,
    ...(params.requestedByUserId ? { requestedByUserId: params.requestedByUserId } : {}),
    requestedAt: normalizeChangeValue(params.requestedAt),
    ...(params.note != null && params.note !== '' ? { note: params.note } : {}),
  });
}

export function buildCheckoutApprovedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  expectedCheckinAt?: Date | string | null;
  source: CheckoutEventSource;
  acceptanceState: CheckoutEventAcceptanceState;
  requestedByUserId?: string | null;
  approvedByUserId: string;
  approvedAt: Date | string;
  note?: string | null;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_APPROVED'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('CHECKOUT_APPROVED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    ...(params.expectedCheckinAt ? { expectedCheckinAt: normalizeChangeValue(params.expectedCheckinAt) } : {}),
    source: params.source,
    acceptanceState: params.acceptanceState,
    ...(params.requestedByUserId ? { requestedByUserId: params.requestedByUserId } : {}),
    approvedByUserId: params.approvedByUserId,
    approvedAt: normalizeChangeValue(params.approvedAt),
    ...(params.note != null && params.note !== '' ? { note: params.note } : {}),
  });
}

export function buildCheckoutRejectedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  source: CheckoutEventSource;
  requestedByUserId?: string | null;
  rejectedByUserId?: string | null;
  rejectedAt: Date | string;
  rejectionNote?: string | null;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_REJECTED'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('CHECKOUT_REJECTED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    source: params.source,
    ...(params.requestedByUserId ? { requestedByUserId: params.requestedByUserId } : {}),
    ...(params.rejectedByUserId ? { rejectedByUserId: params.rejectedByUserId } : {}),
    rejectedAt: normalizeChangeValue(params.rejectedAt),
    ...(params.rejectionNote != null && params.rejectionNote !== '' ? { rejectionNote: params.rejectionNote } : {}),
  });
}

export function buildCheckoutCheckinRequestedPayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  quantity?: number | null;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  source: CheckoutEventSource;
  checkinRequestedByUserId: string;
  checkinRequestedAt: Date | string;
}): Record<string, unknown> & BuiltWorkflowPayload<'CHECKOUT_CHECKIN_REQUESTED'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('CHECKOUT_CHECKIN_REQUESTED', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    ...(params.quantity != null ? { quantity: params.quantity } : {}),
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    source: params.source,
    checkinRequestedByUserId: params.checkinRequestedByUserId,
    checkinRequestedAt: normalizeChangeValue(params.checkinRequestedAt),
  });
}

export function buildAssetCheckinDuePayload(params: {
  checkoutId: string;
  itemKind: CheckoutEventItemKind;
  itemId: string;
  assetId?: string | null;
  clientId: string;
  holderKind: CheckoutEventHolderKind;
  holderId: string;
  holderName?: string | null;
  expectedCheckinAt: Date | string;
  phase: 'reminder' | 'due' | 'overdue';
  daysUntilDue: number;
}): Record<string, unknown> & BuiltWorkflowPayload<'ASSET_CHECKIN_DUE'> {
  const holderName = nonEmptyString(params.holderName);
  return builtWorkflowPayload('ASSET_CHECKIN_DUE', {
    checkoutId: params.checkoutId,
    itemKind: params.itemKind,
    itemId: params.itemId,
    ...(params.assetId ? { assetId: params.assetId } : {}),
    clientId: params.clientId,
    holderKind: params.holderKind,
    holderId: params.holderId,
    ...(holderName ? { holderName } : {}),
    expectedCheckinAt: normalizeChangeValue(params.expectedCheckinAt),
    phase: params.phase,
    daysUntilDue: Math.max(0, Math.trunc(params.daysUntilDue)),
  });
}
