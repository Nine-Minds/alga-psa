import { z } from 'zod';
import { BaseDomainEventPayloadSchema, changesSchema, updatedFieldsSchema, uuidSchema, entityIdSchema } from './commonEventPayloadSchemas';

const assetIdSchema = uuidSchema('Asset ID');
const clientIdSchema = entityIdSchema('Client ID', 'client');
const userIdSchema = entityIdSchema('User ID', 'user');
const fileIdSchema = uuidSchema('File ID');

export const assetCreatedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  clientId: clientIdSchema.optional(),
  createdByUserId: userIdSchema.optional(),
  createdAt: z.string().datetime().optional(),
  assetType: z.string().optional(),
  serialNumber: z.string().optional(),
}).describe('Payload for ASSET_CREATED');

export type AssetCreatedEventPayload = z.infer<typeof assetCreatedEventPayloadSchema>;

export const assetUpdatedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  clientId: clientIdSchema.optional(),
  updatedByUserId: userIdSchema.optional(),
  updatedAt: z.string().datetime().optional(),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
}).describe('Payload for ASSET_UPDATED');

export type AssetUpdatedEventPayload = z.infer<typeof assetUpdatedEventPayloadSchema>;

const ownerTypeSchema = z.string().min(1).describe('Owner type (client/contact/site/etc)');

export const assetAssignedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  previousOwnerType: ownerTypeSchema.optional(),
  previousOwnerId: z.string().optional(),
  newOwnerType: ownerTypeSchema,
  newOwnerId: z.string().min(1),
  assignedAt: z.string().datetime().optional(),
}).describe('Payload for ASSET_ASSIGNED');

export type AssetAssignedEventPayload = z.infer<typeof assetAssignedEventPayloadSchema>;

export const assetUnassignedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  previousOwnerType: ownerTypeSchema,
  previousOwnerId: z.string().min(1),
  unassignedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for ASSET_UNASSIGNED');

export type AssetUnassignedEventPayload = z.infer<typeof assetUnassignedEventPayloadSchema>;

export const assetWarrantyExpiringEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  expiresAt: z.string().datetime(),
  daysUntilExpiry: z.number().int().nonnegative(),
  clientId: clientIdSchema.optional(),
}).describe('Payload for ASSET_WARRANTY_EXPIRING');

export type AssetWarrantyExpiringEventPayload = z.infer<typeof assetWarrantyExpiringEventPayloadSchema>;

export const ASSET_CUSTODY_EVENT_TYPES = ['received', 'moved', 'handed_off', 'shipped', 'returned', 'sealed', 'unsealed'] as const;

export const assetCustodyChangedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  assetId: assetIdSchema,
  custodyId: uuidSchema('Custody ID'),
  clientId: clientIdSchema.optional(),
  ticketId: entityIdSchema('Ticket ID', 'ticket').optional(),
  /** The physical step, or 'updated' for a non-physical edit (purpose, next action, follow-up, condition, accessories). */
  eventType: z.enum([...ASSET_CUSTODY_EVENT_TYPES, 'updated']),
  state: z.enum(['in_office', 'with_vendor', 'closed']),
  purpose: z.enum(['repair', 'warranty_evaluation', 'loaner_prep', 'staging']),
  nextActionParty: z.enum(['msp', 'client', 'vendor']),
  followUpOn: z.string().optional().describe('Calendar date YYYY-MM-DD'),
  locationId: uuidSchema('Stock location ID').optional(),
  bin: z.string().optional(),
  holderUserId: entityIdSchema('Holder user ID', 'user').optional(),
  actorUserId: entityIdSchema('Actor user ID', 'user').optional(),
  occurredAt: z.string().datetime(),
}).describe('Payload for ASSET_CUSTODY_CHANGED');

export type AssetCustodyChangedEventPayload = z.infer<typeof assetCustodyChangedEventPayloadSchema>;

export const CHECKOUT_EVENT_ITEM_KINDS = ['asset', 'license', 'product'] as const;
export const CHECKOUT_EVENT_HOLDER_KINDS = ['contact', 'user', 'location', 'asset', 'client'] as const;
export const CHECKOUT_EVENT_SOURCES = [
  'manual',
  'api',
  'rmm',
  'bundle',
  'import',
  'merge',
  'system',
  'request',
  'receiving',
  'delivery',
  'staging',
] as const;
export const CHECKOUT_EVENT_ACCEPTANCE_STATES = [
  'not_required',
  'pending',
  'accepted',
  'declined',
] as const;
export const CHECKOUT_ACCEPTANCE_METHODS = ['email_link', 'portal', 'msp_marked'] as const;

const checkoutIdSchema = uuidSchema('Checkout ID');
const checkoutItemKindSchema = z.enum(CHECKOUT_EVENT_ITEM_KINDS).describe('Holdable item kind');
const checkoutItemIdSchema = uuidSchema('Item ID');
const checkoutHolderKindSchema = z.enum(CHECKOUT_EVENT_HOLDER_KINDS).describe('Holder kind');
const checkoutHolderIdSchema = uuidSchema('Holder ID');
const checkoutSourceSchema = z.enum(CHECKOUT_EVENT_SOURCES).describe('Checkout source');
const checkoutAcceptanceStateSchema = z.enum(CHECKOUT_EVENT_ACCEPTANCE_STATES).describe('Checkout acceptance state');
const checkoutAcceptanceMethodSchema = z.enum(CHECKOUT_ACCEPTANCE_METHODS).describe('Checkout acceptance method');
const clientLocationIdSchema = entityIdSchema('Location ID', 'client-location');

export const assetCheckedOutEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  expectedCheckinAt: z.string().datetime().optional(),
  source: checkoutSourceSchema,
  acceptanceState: checkoutAcceptanceStateSchema,
  checkedOutAt: z.string().datetime(),
  checkedOutByUserId: userIdSchema.optional(),
  note: z.string().optional(),
  transfer: z.boolean().optional(),
  previousCheckoutId: uuidSchema('Previous Checkout ID').optional(),
  notifyHolder: z.boolean().optional().describe('The dialog asked for a holder receipt email; missing means false'),
}).describe('Payload for ASSET_CHECKED_OUT');

export type AssetCheckedOutEventPayload = z.infer<typeof assetCheckedOutEventPayloadSchema>;

export const assetCheckedInEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  expectedCheckinAt: z.string().datetime().optional(),
  source: checkoutSourceSchema,
  acceptanceState: checkoutAcceptanceStateSchema,
  checkedInAt: z.string().datetime(),
  checkedInByUserId: userIdSchema.optional(),
  note: z.string().optional(),
  status: z.string().min(1).optional(),
  previousStatus: z.string().min(1).optional(),
  locationId: clientLocationIdSchema.optional(),
  transfer: z.boolean().optional(),
  notifyHolder: z.boolean().optional().describe('The dialog asked for a holder receipt email; missing means false'),
}).describe('Payload for ASSET_CHECKED_IN');

export type AssetCheckedInEventPayload = z.infer<typeof assetCheckedInEventPayloadSchema>;

export const checkoutAcceptedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  acceptanceRequestId: uuidSchema('Acceptance Request ID'),
  decisionId: uuidSchema('Acceptance Decision ID').optional(),
  method: checkoutAcceptanceMethodSchema,
  signerName: z.string().min(1),
  signerEmail: z.string().min(1).optional(),
  agreementVersion: z.string().min(1).optional(),
  agreementHash: z.string().min(1).optional(),
  acceptedAt: z.string().datetime(),
}).describe('Payload for CHECKOUT_ACCEPTED');

export type CheckoutAcceptedEventPayload = z.infer<typeof checkoutAcceptedEventPayloadSchema>;

export const checkoutDeclinedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  acceptanceRequestId: uuidSchema('Acceptance Request ID'),
  decisionId: uuidSchema('Acceptance Decision ID').optional(),
  method: checkoutAcceptanceMethodSchema,
  signerName: z.string().min(1).optional(),
  signerEmail: z.string().min(1).optional(),
  comment: z.string().optional(),
  declinedAt: z.string().datetime(),
}).describe('Payload for CHECKOUT_DECLINED');

export type CheckoutDeclinedEventPayload = z.infer<typeof checkoutDeclinedEventPayloadSchema>;

export const checkoutRequestedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  expectedCheckinAt: z.string().datetime().optional(),
  source: checkoutSourceSchema,
  acceptanceState: checkoutAcceptanceStateSchema,
  requestedByUserId: userIdSchema.optional(),
  requestedAt: z.string().datetime(),
  note: z.string().optional(),
}).describe('Payload for CHECKOUT_REQUESTED');

export type CheckoutRequestedEventPayload = z.infer<typeof checkoutRequestedEventPayloadSchema>;

export const checkoutApprovedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  expectedCheckinAt: z.string().datetime().optional(),
  source: checkoutSourceSchema,
  acceptanceState: checkoutAcceptanceStateSchema,
  requestedByUserId: userIdSchema.optional(),
  approvedByUserId: userIdSchema,
  approvedAt: z.string().datetime(),
  note: z.string().optional(),
}).describe('Payload for CHECKOUT_APPROVED');

export type CheckoutApprovedEventPayload = z.infer<typeof checkoutApprovedEventPayloadSchema>;

export const checkoutRejectedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  source: checkoutSourceSchema,
  requestedByUserId: userIdSchema.optional(),
  rejectedByUserId: userIdSchema.optional(),
  rejectedAt: z.string().datetime(),
  rejectionNote: z.string().optional(),
}).describe('Payload for CHECKOUT_REJECTED');

export type CheckoutRejectedEventPayload = z.infer<typeof checkoutRejectedEventPayloadSchema>;

export const checkoutCheckinRequestedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  quantity: z.number().int().positive().optional(),
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().min(1).optional(),
  source: checkoutSourceSchema,
  checkinRequestedByUserId: userIdSchema,
  checkinRequestedAt: z.string().datetime(),
}).describe('Payload for CHECKOUT_CHECKIN_REQUESTED');

export type CheckoutCheckinRequestedEventPayload = z.infer<typeof checkoutCheckinRequestedEventPayloadSchema>;

export const ASSET_CHECKIN_DUE_PHASES = ['reminder', 'due', 'overdue'] as const;

/**
 * Emitted by the `asset.checkin_due` date source (hourly scan, once per phase per expected check-in):
 * `reminder` on the tenant-local date `reminder_lead_days` before the due date, `due` on the due date (the checkout is
 * not overdue yet), `overdue` once it is actually overdue and still open (the tenant-local midnight after a date-only
 * due date, or a timed deadline itself). Only the `overdue` phase feeds the `checkout.overdue` webhook.
 */
export const assetCheckinDueEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  checkoutId: checkoutIdSchema,
  itemKind: checkoutItemKindSchema,
  itemId: checkoutItemIdSchema,
  assetId: assetIdSchema.optional(),
  clientId: clientIdSchema,
  holderKind: checkoutHolderKindSchema,
  holderId: checkoutHolderIdSchema,
  holderName: z.string().optional(),
  expectedCheckinAt: z.string().datetime(),
  phase: z.enum(ASSET_CHECKIN_DUE_PHASES),
  daysUntilDue: z.number().int().nonnegative(),
}).describe('Payload for ASSET_CHECKIN_DUE');

export type AssetCheckinDueEventPayload = z.infer<typeof assetCheckinDueEventPayloadSchema>;

export const fileUploadedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  fileId: fileIdSchema,
  uploadedByUserId: userIdSchema.optional(),
  uploadedAt: z.string().datetime().optional(),
  fileName: z.string().min(1),
  contentType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  storageKey: z.string().min(1),
}).describe('Payload for FILE_UPLOADED');

export type FileUploadedEventPayload = z.infer<typeof fileUploadedEventPayloadSchema>;

export const mediaProcessingSucceededEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  fileId: fileIdSchema,
  processedAt: z.string().datetime().optional(),
  outputs: z.array(z.unknown()).optional(),
  durationMs: z.number().int().nonnegative().optional(),
}).describe('Payload for MEDIA_PROCESSING_SUCCEEDED');

export type MediaProcessingSucceededEventPayload = z.infer<typeof mediaProcessingSucceededEventPayloadSchema>;

export const mediaProcessingFailedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  fileId: fileIdSchema,
  failedAt: z.string().datetime().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().min(1),
  retryable: z.boolean().optional(),
}).describe('Payload for MEDIA_PROCESSING_FAILED');

export type MediaProcessingFailedEventPayload = z.infer<typeof mediaProcessingFailedEventPayloadSchema>;
