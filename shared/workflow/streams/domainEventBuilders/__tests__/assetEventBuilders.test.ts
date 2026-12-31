import { describe, expect, it } from 'vitest';
import {
  CorePayloadSchemas,
  buildWorkflowPayload,
  workflowEventPayloadSchemas,
} from '@alga-psa/event-schemas';
import {
  assetAssignedEventPayloadSchema,
  assetCheckedInEventPayloadSchema,
  assetCheckedOutEventPayloadSchema,
  assetCreatedEventPayloadSchema,
  assetUnassignedEventPayloadSchema,
  assetUpdatedEventPayloadSchema,
  assetWarrantyExpiringEventPayloadSchema,
  checkoutAcceptedEventPayloadSchema,
  checkoutApprovedEventPayloadSchema,
  checkoutCheckinRequestedEventPayloadSchema,
  checkoutDeclinedEventPayloadSchema,
  checkoutRejectedEventPayloadSchema,
  checkoutRequestedEventPayloadSchema,
} from '@alga-psa/event-schemas';
import {
  buildAssetAssignedPayload,
  buildAssetCheckedInPayload,
  buildAssetCheckedOutPayload,
  buildAssetCreatedPayload,
  buildAssetUnassignedPayload,
  buildAssetUpdatedPayload,
  buildAssetWarrantyExpiringPayload,
  buildCheckoutAcceptedPayload,
  buildCheckoutApprovedPayload,
  buildCheckoutCheckinRequestedPayload,
  buildCheckoutDeclinedPayload,
  buildCheckoutRejectedPayload,
  buildCheckoutRequestedPayload,
  computeAssetWarrantyExpiring,
} from '../assetEventBuilders';

describe('assetEventBuilders', () => {
  const tenantId = '7e8a6f60-7a47-4f20-b2ac-5b77a3b5c9fd';
  const actorUserId = 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0';
  const assetId = '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
  const clientId = 'b3d1b8a8-3ed2-4c5e-8b0f-5d1d646bf2e2';
  const occurredAt = '2026-01-23T12:00:00.000Z';

  const ctx = {
    tenantId,
    occurredAt,
    actor: { actorType: 'USER' as const, actorUserId },
  };

  it('builds ASSET_CREATED payloads compatible with schema', () => {
    const payload = buildWorkflowPayload(
      buildAssetCreatedPayload({
        assetId,
        clientId,
        createdByUserId: actorUserId,
        createdAt: occurredAt,
        assetType: 'workstation',
        serialNumber: 'SN-123',
      }),
      ctx
    );

    expect(assetCreatedEventPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('builds ASSET_UPDATED payloads with camelCase updatedFields/changes', () => {
    const before = {
      asset_id: assetId,
      client_id: clientId,
      name: 'Old Name',
      serial_number: 'SN-123',
      network_device: { management_ip: '10.0.0.1' },
    };
    const after = {
      asset_id: assetId,
      client_id: clientId,
      name: 'New Name',
      serial_number: 'SN-123',
      network_device: { management_ip: '10.0.0.2' },
    };

    const payload = buildWorkflowPayload(
      buildAssetUpdatedPayload({
        assetId,
        before,
        after,
        updatedPaths: ['name', 'network_device.management_ip'],
        updatedAt: occurredAt,
        updatedByUserId: actorUserId,
      }),
      ctx
    );

    expect(payload.updatedFields).toEqual(['name', 'networkDevice.managementIp']);
    expect(payload.changes).toEqual({
      name: { previous: 'Old Name', new: 'New Name' },
      'networkDevice.managementIp': { previous: '10.0.0.1', new: '10.0.0.2' },
    });
    expect(assetUpdatedEventPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('builds ASSET_ASSIGNED and ASSET_UNASSIGNED payloads compatible with schema', () => {
    const assigned = buildWorkflowPayload(
      buildAssetAssignedPayload({
        assetId,
        previousOwnerType: 'client',
        previousOwnerId: clientId,
        newOwnerType: 'ticket',
        newOwnerId: 'ticket-123',
        assignedAt: occurredAt,
      }),
      ctx
    );
    expect(assetAssignedEventPayloadSchema.safeParse(assigned).success).toBe(true);

    const unassigned = buildWorkflowPayload(
      buildAssetUnassignedPayload({
        assetId,
        previousOwnerType: 'ticket',
        previousOwnerId: 'ticket-123',
        unassignedAt: occurredAt,
        reason: 'manual_detach',
      }),
      ctx
    );
    expect(assetUnassignedEventPayloadSchema.safeParse(unassigned).success).toBe(true);
  });

  it('computes warranty expiring threshold crossing and builds schema-compatible payloads', () => {
    const computed = computeAssetWarrantyExpiring({
      now: '2026-01-01T00:00:00.000Z',
      previousExpiresAt: '2026-03-15T00:00:00.000Z',
      newExpiresAt: '2026-01-15T00:00:00.000Z',
      windowDays: 30,
    });

    expect(computed).toEqual({ expiresAt: '2026-01-15T00:00:00.000Z', daysUntilExpiry: 14 });

    const payload = buildWorkflowPayload(
      buildAssetWarrantyExpiringPayload({
        assetId,
        clientId,
        ...computed!,
      }),
      ctx
    );

    expect(assetWarrantyExpiringEventPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('builds ASSET_CHECKED_OUT payloads compatible with CorePayloadSchemas and workflowEventPayloadSchemas', () => {
    const checkoutId = '24f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const previousCheckoutId = '34f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const contactId = '44f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';

    const payload = buildWorkflowPayload(
      buildAssetCheckedOutPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        quantity: 1,
        holderKind: 'contact',
        holderId: contactId,
        holderName: 'Jane Doe',
        expectedCheckinAt: '2026-02-01T12:00:00.000Z',
        source: 'manual',
        acceptanceState: 'pending',
        checkedOutAt: occurredAt,
        checkedOutByUserId: actorUserId,
        note: 'Loaner laptop',
        transfer: true,
        previousCheckoutId,
      }),
      ctx,
    );

    expect(assetCheckedOutEventPayloadSchema.safeParse(payload).success).toBe(true);
    expect(CorePayloadSchemas.ASSET_CHECKED_OUT.safeParse(payload).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.AssetCheckedOut.v1'].safeParse(payload).success).toBe(true);

    const minimal = buildWorkflowPayload(
      buildAssetCheckedOutPayload({
        checkoutId,
        itemKind: 'license',
        itemId: '54f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
        assetId: null,
        clientId,
        quantity: null,
        holderKind: 'user',
        holderId: actorUserId,
        holderName: '   ',
        expectedCheckinAt: null,
        source: 'api',
        acceptanceState: 'not_required',
        checkedOutAt: new Date(occurredAt),
        checkedOutByUserId: null,
        note: null,
        transfer: null,
        previousCheckoutId: null,
      }),
      { tenantId, occurredAt, actor: { actorType: 'SYSTEM' } },
    );

    expect(minimal).not.toHaveProperty('assetId');
    expect(minimal).not.toHaveProperty('holderName');
    expect(minimal).not.toHaveProperty('expectedCheckinAt');
    expect(minimal).not.toHaveProperty('checkedOutByUserId');
    expect(minimal).not.toHaveProperty('note');
    expect(minimal).not.toHaveProperty('transfer');
    expect(minimal).not.toHaveProperty('previousCheckoutId');
    expect(CorePayloadSchemas.ASSET_CHECKED_OUT.safeParse(minimal).success).toBe(true);
  });

  it('builds ASSET_CHECKED_IN payloads compatible with CorePayloadSchemas and workflowEventPayloadSchemas', () => {
    const checkoutId = '24f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const locationId = '64f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const contactId = '44f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';

    const payload = buildWorkflowPayload(
      buildAssetCheckedInPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        quantity: 1,
        holderKind: 'contact',
        holderId: contactId,
        holderName: 'Jane Doe',
        expectedCheckinAt: '2026-02-01T12:00:00.000Z',
        source: 'manual',
        acceptanceState: 'accepted',
        checkedInAt: occurredAt,
        checkedInByUserId: actorUserId,
        note: 'Returned with charger',
        status: 'in_stock',
        previousStatus: 'active',
        locationId,
        transfer: false,
      }),
      ctx,
    );

    expect(assetCheckedInEventPayloadSchema.safeParse(payload).success).toBe(true);
    expect(CorePayloadSchemas.ASSET_CHECKED_IN.safeParse(payload).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.AssetCheckedIn.v1'].safeParse(payload).success).toBe(true);
  });

  it('builds CHECKOUT_ACCEPTED and CHECKOUT_DECLINED payloads compatible with registered schemas', () => {
    const checkoutId = '24f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const contactId = '44f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const acceptanceRequestId = '74f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const decisionId = '84f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';

    const accepted = buildWorkflowPayload(
      buildCheckoutAcceptedPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        holderKind: 'contact',
        holderId: contactId,
        acceptanceRequestId,
        decisionId,
        method: 'email_link',
        signerName: 'Jane Doe',
        signerEmail: 'jane@example.com',
        agreementVersion: '2',
        agreementHash: 'sha256:1234567890abcdef',
        acceptedAt: occurredAt,
      }),
      ctx,
    );

    expect(checkoutAcceptedEventPayloadSchema.safeParse(accepted).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_ACCEPTED.safeParse(accepted).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.CheckoutAccepted.v1'].safeParse(accepted).success).toBe(true);

    const declined = buildWorkflowPayload(
      buildCheckoutDeclinedPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        holderKind: 'contact',
        holderId: contactId,
        acceptanceRequestId,
        decisionId: null,
        method: 'portal',
        signerName: null,
        signerEmail: null,
        comment: 'Damaged screen on arrival',
        declinedAt: occurredAt,
      }),
      ctx,
    );

    expect(declined).not.toHaveProperty('decisionId');
    expect(declined).not.toHaveProperty('signerName');
    expect(declined).not.toHaveProperty('signerEmail');
    expect(checkoutDeclinedEventPayloadSchema.safeParse(declined).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_DECLINED.safeParse(declined).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.CheckoutDeclined.v1'].safeParse(declined).success).toBe(true);
  });

  it('builds CHECKOUT_REQUESTED, CHECKOUT_APPROVED, and CHECKOUT_REJECTED payloads compatible with registered schemas', () => {
    const checkoutId = '24f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';
    const holderUserId = '54f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a';

    const requested = buildWorkflowPayload(
      buildCheckoutRequestedPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        quantity: 1,
        holderKind: 'user',
        holderId: holderUserId,
        holderName: 'Morgan Tech',
        expectedCheckinAt: '2026-02-01T12:00:00.000Z',
        source: 'manual',
        acceptanceState: 'not_required',
        requestedByUserId: holderUserId,
        requestedAt: occurredAt,
        note: 'Need loaner laptop',
      }),
      ctx,
    );

    expect(checkoutRequestedEventPayloadSchema.safeParse(requested).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_REQUESTED.safeParse(requested).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.CheckoutRequested.v1'].safeParse(requested).success).toBe(true);

    const approved = buildWorkflowPayload(
      buildCheckoutApprovedPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        quantity: 1,
        holderKind: 'user',
        holderId: holderUserId,
        holderName: 'Morgan Tech',
        expectedCheckinAt: '2026-02-01T12:00:00.000Z',
        source: 'manual',
        acceptanceState: 'not_required',
        requestedByUserId: holderUserId,
        approvedByUserId: actorUserId,
        approvedAt: occurredAt,
        note: 'Approved for field work',
      }),
      ctx,
    );

    expect(checkoutApprovedEventPayloadSchema.safeParse(approved).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_APPROVED.safeParse(approved).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.CheckoutApproved.v1'].safeParse(approved).success).toBe(true);

    const rejected = buildWorkflowPayload(
      buildCheckoutRejectedPayload({
        checkoutId,
        itemKind: 'license',
        itemId: assetId,
        assetId: null,
        clientId,
        quantity: 1,
        holderKind: 'user',
        holderId: holderUserId,
        holderName: null,
        source: 'request',
        requestedByUserId: holderUserId,
        rejectedByUserId: actorUserId,
        rejectedAt: occurredAt,
        rejectionNote: 'Use shared seat instead',
      }),
      ctx,
    );

    expect(rejected).not.toHaveProperty('assetId');
    expect(rejected).not.toHaveProperty('holderName');
    expect(checkoutRejectedEventPayloadSchema.safeParse(rejected).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_REJECTED.safeParse(rejected).success).toBe(true);
    expect(workflowEventPayloadSchemas['payload.CheckoutRejected.v1'].safeParse(rejected).success).toBe(true);

    const checkinRequested = buildWorkflowPayload(
      buildCheckoutCheckinRequestedPayload({
        checkoutId,
        itemKind: 'asset',
        itemId: assetId,
        assetId,
        clientId,
        quantity: 1,
        holderKind: 'user',
        holderId: holderUserId,
        holderName: '',
        source: 'manual',
        checkinRequestedByUserId: holderUserId,
        checkinRequestedAt: occurredAt,
      }),
      ctx,
    );

    expect(checkinRequested).toMatchObject({ checkinRequestedByUserId: holderUserId, assetId });
    expect(checkinRequested).not.toHaveProperty('holderName');
    expect(checkoutCheckinRequestedEventPayloadSchema.safeParse(checkinRequested).success).toBe(true);
    expect(CorePayloadSchemas.CHECKOUT_CHECKIN_REQUESTED.safeParse(checkinRequested).success).toBe(true);
    expect(
      workflowEventPayloadSchemas['payload.CheckoutCheckinRequested.v1'].safeParse(checkinRequested).success,
    ).toBe(true);
  });
});

