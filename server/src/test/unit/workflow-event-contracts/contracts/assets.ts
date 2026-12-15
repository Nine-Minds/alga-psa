import {
  buildAssetAssignedPayload,
  buildAssetCheckedInPayload,
  buildAssetCheckedOutPayload,
  buildAssetCreatedPayload,
  buildAssetCustodyChangedPayload,
  buildAssetUnassignedPayload,
  buildAssetUpdatedPayload,
  buildAssetWarrantyExpiringPayload,
  buildAssetCheckinDuePayload,
  buildCheckoutAcceptedPayload,
  buildCheckoutApprovedPayload,
  buildCheckoutCheckinRequestedPayload,
  buildCheckoutDeclinedPayload,
  buildCheckoutRejectedPayload,
  buildCheckoutRequestedPayload,
  computeAssetWarrantyExpiring,
} from '@alga-psa/workflow-streams';
import type { EmitterContracts } from '../registryTypes';
import { IDS, NOW, EARLIER } from '../fixtures';

/**
 * Assets. The server-side REST AssetService used to publish hand-built ASSET_CREATED / ASSET_UPDATED
 * literals (userId/timestamp, and `changes` as the raw request body, which the registered schema
 * rejects); it now uses the same builders as assetActions.
 */

const ASSET_ACTIONS = 'packages/assets/src/actions/assetActions.ts';
const ASSET_SERVICE = 'server/src/lib/api/services/AssetService.ts';
const CHECKOUT_MODEL = 'shared/models/assetCheckoutModel.ts';
const CUSTODY_CORE = 'packages/assets/src/lib/custody/publishCustodyChanged.ts';
const WARRANTY_SOURCE = 'packages/jobs/src/lib/dateTriggers/sources/assetWarrantyEnd.ts';
const CHECKIN_DUE_SOURCE = 'packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue.ts';

type AssetEventType =
  | 'ASSET_CREATED'
  | 'ASSET_UPDATED'
  | 'ASSET_ASSIGNED'
  | 'ASSET_UNASSIGNED'
  | 'ASSET_WARRANTY_EXPIRING'
  | 'ASSET_CHECKIN_DUE'
  | 'ASSET_CUSTODY_CHANGED'
  | 'ASSET_CHECKED_OUT'
  | 'ASSET_CHECKED_IN'
  | 'CHECKOUT_REQUESTED'
  | 'CHECKOUT_APPROVED'
  | 'CHECKOUT_REJECTED'
  | 'CHECKOUT_CHECKIN_REQUESTED'
  | 'CHECKOUT_ACCEPTED'
  | 'CHECKOUT_DECLINED';

const user = { actor: { actorType: 'USER' as const, actorUserId: IDS.user }, occurredAt: NOW };

const assetBefore = {
  asset_id: IDS.asset,
  client_id: IDS.client,
  name: 'FIN-LT-014',
  status: 'active',
  location_id: null,
  warranty_end_date: '2026-12-31T00:00:00.000Z',
  updated_at: EARLIER,
};
const assetAfter = { ...assetBefore, name: 'FIN-LT-014 (spare)', status: 'in_repair', updated_at: NOW };

const warrantyWindow = () =>
  computeAssetWarrantyExpiring({
    now: NOW,
    previousExpiresAt: undefined,
    newExpiresAt: '2026-08-05T00:00:00.000Z',
    windowDays: 30,
  })!;

export const assetContracts = {
  ASSET_CREATED: {
    status: 'covered',
    cases: [
      {
        site: `${ASSET_ACTIONS}#createAssetRecord`,
        ctx: user,
        build: () =>
          buildAssetCreatedPayload({
            assetId: IDS.asset,
            clientId: IDS.client,
            createdByUserId: IDS.user,
            createdAt: EARLIER,
            assetType: 'workstation',
            serialNumber: 'SN-48211',
          }),
      },
      {
        site: `${ASSET_SERVICE}#AssetService.create`,
        ctx: user,
        build: () =>
          buildAssetCreatedPayload({
            assetId: IDS.asset,
            clientId: IDS.client,
            createdByUserId: IDS.user,
            createdAt: new Date(NOW),
            assetType: 'server',
          }),
      },
    ],
  },
  ASSET_UPDATED: {
    status: 'covered',
    cases: [
      {
        site: `${ASSET_ACTIONS}#updateAssetRecord`,
        ctx: user,
        build: () =>
          buildAssetUpdatedPayload({
            assetId: IDS.asset,
            before: assetBefore,
            after: assetAfter,
            updatedPaths: ['name', 'status'],
            updatedByUserId: IDS.user,
            updatedAt: NOW,
          }),
      },
      {
        site: `${ASSET_SERVICE}#AssetService.update`,
        ctx: user,
        build: () =>
          buildAssetUpdatedPayload({
            assetId: IDS.asset,
            before: assetBefore,
            after: { ...assetAfter, updated_at: new Date(NOW) },
            updatedPaths: ['status'],
            updatedByUserId: IDS.user,
            updatedAt: new Date(NOW),
          }),
      },
    ],
  },
  ASSET_ASSIGNED: {
    status: 'covered',
    cases: [
      {
        // reassigned to another client on update
        site: `${ASSET_ACTIONS}#updateAssetRecord`,
        ctx: user,
        build: () =>
          buildAssetAssignedPayload({
            assetId: IDS.asset,
            previousOwnerType: 'client',
            previousOwnerId: IDS.client,
            newOwnerType: 'client',
            newOwnerId: IDS.otherClient,
            assignedAt: NOW,
          }),
      },
      {
        // linked to a ticket
        site: `${ASSET_ACTIONS}#createAssetAssociation`,
        ctx: user,
        build: () =>
          buildAssetAssignedPayload({
            assetId: IDS.asset,
            newOwnerType: 'ticket',
            newOwnerId: IDS.ticket,
            assignedAt: NOW,
          }),
      },
      {
        // checked out to a contact holder via the checkout engine
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: user,
        build: () =>
          buildAssetAssignedPayload({
            assetId: IDS.asset,
            newOwnerType: 'contact',
            newOwnerId: IDS.contact,
            assignedAt: NOW,
          }),
      },
      {
        // transferred from a contact holder to a user holder via the checkout engine
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: user,
        build: () =>
          buildAssetAssignedPayload({
            assetId: IDS.asset,
            previousOwnerType: 'contact',
            previousOwnerId: IDS.contact,
            newOwnerType: 'user',
            newOwnerId: IDS.user,
            assignedAt: NOW,
          }),
      },
      {
        // checked out to a location holder via the checkout engine
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetAssignedPayload({
            assetId: IDS.asset,
            newOwnerType: 'location',
            newOwnerId: IDS.location,
            assignedAt: NOW,
          }),
      },
    ],
  },
  ASSET_UNASSIGNED: {
    status: 'covered',
    cases: [
      {
        site: `${ASSET_ACTIONS}#removeAssetAssociation`,
        ctx: user,
        build: () =>
          buildAssetUnassignedPayload({
            assetId: IDS.asset,
            previousOwnerType: 'ticket',
            previousOwnerId: IDS.ticket,
            unassignedAt: NOW,
            reason: 'manual_detach',
          }),
      },
      {
        // checked in from a contact holder via the checkout engine
        site: `${CHECKOUT_MODEL}#checkIn`,
        ctx: user,
        build: () =>
          buildAssetUnassignedPayload({
            assetId: IDS.asset,
            previousOwnerType: 'contact',
            previousOwnerId: IDS.contact,
            unassignedAt: NOW,
            reason: 'Returned in good condition',
          }),
      },
      {
        // prior holder closed during a transfer checkout
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetUnassignedPayload({
            assetId: IDS.asset,
            previousOwnerType: 'location',
            previousOwnerId: IDS.location,
            unassignedAt: NOW,
            reason: 'transfer',
          }),
      },
    ],
  },
  ASSET_WARRANTY_EXPIRING: {
    status: 'covered',
    cases: [
      {
        site: `${ASSET_ACTIONS}#createAssetRecord`,
        ctx: user,
        build: () =>
          buildAssetWarrantyExpiringPayload({ assetId: IDS.asset, clientId: IDS.client, ...warrantyWindow() }),
      },
      {
        site: `${ASSET_ACTIONS}#updateAssetRecord`,
        ctx: user,
        build: () =>
          buildAssetWarrantyExpiringPayload({ assetId: IDS.asset, clientId: IDS.otherClient, ...warrantyWindow() }),
      },
      {
        // daily date-trigger job: SYSTEM actor, expiry at tenant-local midnight of the warranty date
        site: `${WARRANTY_SOURCE}#assetWarrantyEndSource`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetWarrantyExpiringPayload({
            assetId: IDS.asset,
            clientId: IDS.client,
            expiresAt: '2026-08-05T00:00:00.000Z',
            daysUntilExpiry: 20,
          }),
      },
    ],
  },
  ASSET_CHECKIN_DUE: {
    status: 'covered',
    cases: [
      {
        // hourly date-trigger scan: SYSTEM actor, one emission per (checkout, phase, expected date)
        site: `${CHECKIN_DUE_SOURCE}#assetCheckinDueSource`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetCheckinDuePayload({
            checkoutId: IDS.asset,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            holderKind: 'contact',
            holderId: IDS.contact,
            expectedCheckinAt: '2026-08-05T00:00:00.000Z',
            phase: 'reminder',
            daysUntilDue: 3,
          }),
      },
      {
        site: `${CHECKIN_DUE_SOURCE}#assetCheckinDueSource`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetCheckinDuePayload({
            checkoutId: IDS.asset,
            itemKind: 'product',
            itemId: IDS.contact,
            clientId: IDS.client,
            holderKind: 'contact',
            holderId: IDS.contact,
            expectedCheckinAt: '2026-08-05T00:00:00.000Z',
            phase: 'due',
            daysUntilDue: 0,
          }),
      },
      {
        // the overdue phase (the source of checkout.overdue), with a timed deadline
        site: `${CHECKIN_DUE_SOURCE}#assetCheckinDueSource`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetCheckinDuePayload({
            checkoutId: IDS.asset,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            holderKind: 'contact',
            holderId: IDS.contact,
            holderName: 'Pat Holder',
            expectedCheckinAt: '2026-08-05T15:30:00.000Z',
            phase: 'overdue',
            daysUntilDue: 0,
          }),
      },
    ],
  },
  ASSET_CUSTODY_CHANGED: {
    status: 'covered',
    cases: [
      {
        site: `${CUSTODY_CORE}#publishCustodyChanged`,
        ctx: user,
        build: () =>
          buildAssetCustodyChangedPayload({
            assetId: IDS.asset,
            custodyId: IDS.asset,
            clientId: IDS.client,
            ticketId: IDS.ticket,
            eventType: 'moved',
            state: 'in_office',
            purpose: 'repair',
            nextActionParty: 'vendor',
            followUpOn: '2026-10-30',
            locationId: IDS.asset,
            bin: 'Shelf C1',
            holderUserId: IDS.user,
            actorUserId: IDS.user,
            occurredAt: NOW,
          }),
      },
    ],
  },
  ASSET_CHECKED_OUT: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: user,
        build: () =>
          buildAssetCheckedOutPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'contact',
            holderId: IDS.contact,
            holderName: 'Jane Doe',
            expectedCheckinAt: '2026-08-01T12:00:00.000Z',
            source: 'manual',
            acceptanceState: 'not_required',
            checkedOutAt: NOW,
            checkedOutByUserId: IDS.user,
            note: 'Issued laptop',
            notifyHolder: true,
          }),
      },
      {
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetCheckedOutPayload({
            checkoutId: IDS.interaction,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'user',
            holderId: IDS.user,
            holderName: 'Alex Rivera',
            source: 'rmm',
            acceptanceState: 'not_required',
            checkedOutAt: NOW,
            transfer: true,
            previousCheckoutId: IDS.note,
          }),
      },
    ],
  },
  ASSET_CHECKED_IN: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#checkIn`,
        ctx: user,
        build: () =>
          buildAssetCheckedInPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'contact',
            holderId: IDS.contact,
            holderName: 'Jane Doe',
            expectedCheckinAt: '2026-08-01T12:00:00.000Z',
            source: 'manual',
            acceptanceState: 'not_required',
            checkedInAt: NOW,
            checkedInByUserId: IDS.user,
            note: 'Returned clean',
            status: 'in_stock',
            previousStatus: 'active',
            locationId: IDS.location,
            notifyHolder: true,
          }),
      },
      {
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: { actor: { actorType: 'SYSTEM' }, occurredAt: NOW },
        build: () =>
          buildAssetCheckedInPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'contact',
            holderId: IDS.contact,
            holderName: 'Jane Doe',
            source: 'manual',
            acceptanceState: 'not_required',
            checkedInAt: NOW,
            note: 'Reassigned to new holder',
            transfer: true,
          }),
      },
    ],
  },
  CHECKOUT_REQUESTED: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#checkOut`,
        ctx: user,
        build: () =>
          buildCheckoutRequestedPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'user',
            holderId: IDS.user,
            holderName: 'Alex Rivera',
            expectedCheckinAt: '2026-08-01T12:00:00.000Z',
            source: 'manual',
            acceptanceState: 'not_required',
            requestedByUserId: IDS.user,
            requestedAt: NOW,
            note: 'Requesting MSP loaner laptop',
          }),
      },
    ],
  },
  CHECKOUT_APPROVED: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#approveCheckout`,
        ctx: user,
        build: () =>
          buildCheckoutApprovedPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'user',
            holderId: IDS.technician,
            holderName: 'Sam Technician',
            expectedCheckinAt: '2026-08-01T12:00:00.000Z',
            source: 'manual',
            acceptanceState: 'not_required',
            requestedByUserId: IDS.technician,
            approvedByUserId: IDS.user,
            approvedAt: NOW,
            note: 'Approved by IT Manager',
          }),
      },
    ],
  },
  CHECKOUT_REJECTED: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#rejectCheckout`,
        ctx: user,
        build: () =>
          buildCheckoutRejectedPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'user',
            holderId: IDS.technician,
            holderName: 'Sam Technician',
            source: 'manual',
            requestedByUserId: IDS.technician,
            rejectedByUserId: IDS.user,
            rejectedAt: NOW,
            rejectionNote: 'Use pool loaner instead',
          }),
      },
    ],
  },
  CHECKOUT_CHECKIN_REQUESTED: {
    status: 'covered',
    cases: [
      {
        site: `${CHECKOUT_MODEL}#requestCheckin`,
        ctx: { actor: { actorType: 'USER' as const, actorUserId: IDS.technician }, occurredAt: NOW },
        build: () =>
          buildCheckoutCheckinRequestedPayload({
            checkoutId: IDS.note,
            itemKind: 'asset',
            itemId: IDS.asset,
            assetId: IDS.asset,
            clientId: IDS.client,
            quantity: 1,
            holderKind: 'user',
            holderId: IDS.technician,
            holderName: 'Sam Technician',
            source: 'manual',
            checkinRequestedByUserId: IDS.technician,
            checkinRequestedAt: NOW,
          }),
      },
    ],
  },
  CHECKOUT_ACCEPTED: {
    status: 'no-product-emitter',
    ticket: 'alga-2026-0002944',
    reason: 'Catalogued in S5; product emitter lands with the checkout acceptance flow in S31.',
    builderProbe: {
      site: 'shared/workflow/streams/domainEventBuilders/assetEventBuilders.ts#buildCheckoutAcceptedPayload',
      ctx: { actor: { actorType: 'CONTACT', actorContactId: IDS.contact }, occurredAt: NOW },
      build: () =>
        buildCheckoutAcceptedPayload({
          checkoutId: IDS.note,
          itemKind: 'asset',
          itemId: IDS.asset,
          assetId: IDS.asset,
          clientId: IDS.client,
          holderKind: 'contact',
          holderId: IDS.contact,
          acceptanceRequestId: IDS.document,
          decisionId: IDS.otherDocument,
          method: 'email_link',
          signerName: 'Jane Doe',
          signerEmail: 'jane@acme.example',
          agreementVersion: '1',
          agreementHash: 'sha256:abcdef123456',
          acceptedAt: NOW,
        }),
    },
  },
  CHECKOUT_DECLINED: {
    status: 'no-product-emitter',
    ticket: 'alga-2026-0002944',
    reason: 'Catalogued in S5; product emitter lands with the checkout acceptance flow in S31.',
    builderProbe: {
      site: 'shared/workflow/streams/domainEventBuilders/assetEventBuilders.ts#buildCheckoutDeclinedPayload',
      ctx: { actor: { actorType: 'CONTACT', actorContactId: IDS.contact }, occurredAt: NOW },
      build: () =>
        buildCheckoutDeclinedPayload({
          checkoutId: IDS.note,
          itemKind: 'asset',
          itemId: IDS.asset,
          assetId: IDS.asset,
          clientId: IDS.client,
          holderKind: 'contact',
          holderId: IDS.contact,
          acceptanceRequestId: IDS.document,
          decisionId: IDS.otherDocument,
          method: 'portal',
          signerName: 'Jane Doe',
          signerEmail: 'jane@acme.example',
          comment: 'Wrong serial number delivered',
          declinedAt: NOW,
        }),
    },
  },
} satisfies Pick<EmitterContracts, AssetEventType>;
