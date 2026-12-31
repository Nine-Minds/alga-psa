/**
 * "Check out to requester" destination (S41 / F066): target-field allowlist, answer validation,
 * and the failures resolveTarget reports before anything is written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  contact: undefined as { contact_name_id: string; client_id: string | null } | undefined,
  existing: undefined as { checkout_id: string; state: string } | undefined,
  enabled: true,
  resolved: { ok: true, kind: 'asset', id: 'a', name: 'Latitude', stockLocationId: null } as any,
  resolveCalls: [] as unknown[][],
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  tenantDb: () => ({
    table: (name: string) => {
      const chain: any = {
        where: () => chain,
        whereIn: () => chain,
        whereNull: () => chain,
        first: async () => (name === 'contacts' ? state.contact : state.existing),
      };
      return chain;
    },
  }),
}));
vi.mock('@alga-psa/shared/models/assetCheckoutModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/models/assetCheckoutModel')>()),
  checkOut: vi.fn(),
}));
vi.mock('../../../lib/service-requests/equipmentField', () => ({
  isEquipmentFieldEnabled: async () => state.enabled,
  resolveEquipmentRequest: async (...args: unknown[]) => {
    state.resolveCalls.push(args);
    return state.resolved;
  },
}));

import {
  EQUIPMENT_CHECKOUT_DESTINATION_KIND,
  EQUIPMENT_CHECKOUT_TARGET_FIELD,
  equipmentCheckoutDestinationProvider as provider,
} from '../../../lib/service-requests/mapping/destinations/equipmentCheckoutDestinationProvider';
import {
  getMappingDestinationProvider,
  listMappingTargetFieldCatalog,
} from '../../../lib/service-requests/mapping/destinations';

const ASSET_ID = '5d7f4d3e-3c1b-4a8e-9a53-2f6a7d9b1c01';
const CLIENT = 'c1';

function ctx(overrides: { contactId?: string | null; answer?: unknown } = {}) {
  return {
    knex: {} as never,
    tenant: 't1',
    rule: {
      ruleId: 'r1',
      questionKey: 'laptop',
      destinationKind: EQUIPMENT_CHECKOUT_DESTINATION_KIND,
      targetFieldKey: EQUIPMENT_CHECKOUT_TARGET_FIELD,
    },
    submission: {
      submissionId: 's1',
      definitionId: 'd1',
      definitionVersionId: 'v1',
      clientId: CLIENT,
      contactId: 'contactId' in overrides ? overrides.contactId : 'k1',
      requesterUserId: 'u1',
      submittedPayload: { laptop: 'answer' in overrides ? overrides.answer : `asset:${ASSET_ID}` },
      formSchema: {},
    },
  } as any;
}

beforeEach(() => {
  state.contact = { contact_name_id: 'k1', client_id: CLIENT };
  state.existing = undefined;
  state.enabled = true;
  state.resolved = { ok: true, kind: 'asset', id: ASSET_ID, name: 'Latitude 5440', stockLocationId: null };
  state.resolveCalls = [];
});

describe('destination registration and allowlist', () => {
  it('is registered under its own kind with one allowlisted target field', () => {
    expect(getMappingDestinationProvider(EQUIPMENT_CHECKOUT_DESTINATION_KIND)).toBe(provider);
    expect(provider.listTargetFields().map((field) => field.fieldKey)).toEqual([EQUIPMENT_CHECKOUT_TARGET_FIELD]);
    expect(provider.getTargetField('anything_else')).toBeUndefined();
    expect(listMappingTargetFieldCatalog().find((entry) => entry.kind === EQUIPMENT_CHECKOUT_DESTINATION_KIND))
      .toMatchObject({ kindDisplayName: 'Check out to requester' });
  });

  it('needs the permission to update assets', () => {
    expect(provider.getTargetField(EQUIPMENT_CHECKOUT_TARGET_FIELD)?.requiredPermission).toEqual({
      resource: 'asset',
      action: 'update',
    });
  });

  it('accepts only an item reference', () => {
    const field = provider.getTargetField(EQUIPMENT_CHECKOUT_TARGET_FIELD)!;
    expect(field.validate(`asset:${ASSET_ID}`)).toEqual({ ok: true });
    expect(field.validate(`product:${ASSET_ID}`)).toEqual({ ok: true });
    expect(field.validate('a laptop')).toMatchObject({ ok: false });
    expect(field.coerce(null)).toMatchObject({ ok: false });
  });
});

describe('resolveTarget', () => {
  it('resolves to the item id and name for the requester\'s own client', async () => {
    await expect(provider.resolveTarget(ctx())).resolves.toEqual({
      ok: true,
      targetRef: ASSET_ID,
      targetDisplay: 'Latitude 5440',
    });
    // Always checked against the submission's client, never one the answer carries.
    expect(state.resolveCalls[0].slice(1, 3)).toEqual(['t1', CLIENT]);
  });

  it('fails when the tenant does not have asset-checkout on', async () => {
    state.enabled = false;
    await expect(provider.resolveTarget(ctx())).resolves.toMatchObject({
      ok: false,
      errorCode: 'failed_validation',
      errorDetail: 'Equipment checkout requests are not enabled for this tenant',
    });
  });

  it('fails without a requester contact, or with a contact of a different client', async () => {
    await expect(provider.resolveTarget(ctx({ contactId: null }))).resolves.toMatchObject({
      ok: false,
      errorDetail: 'The request has no requester contact to check equipment out to',
    });
    state.contact = { contact_name_id: 'k1', client_id: 'other-client' };
    await expect(provider.resolveTarget(ctx())).resolves.toMatchObject({
      ok: false,
      errorDetail: 'The requester contact belongs to a different client than the request',
    });
    state.contact = undefined;
    await expect(provider.resolveTarget(ctx())).resolves.toMatchObject({ ok: false });
  });

  it('reports why an item can no longer be requested', async () => {
    state.resolved = { ok: false, reason: 'unavailable', detail: '"Latitude" is no longer available' };
    await expect(provider.resolveTarget(ctx())).resolves.toEqual({
      ok: false,
      errorCode: 'failed_validation',
      errorDetail: '"Latitude" is no longer available',
    });
  });

  it('treats its own earlier request as resolved, not as unavailable', async () => {
    state.existing = { checkout_id: 'c1', state: 'requested' };
    state.resolved = { ok: false, reason: 'unavailable', detail: 'busy' };
    await expect(provider.resolveTarget(ctx())).resolves.toMatchObject({ ok: true, targetRef: ASSET_ID });
    expect(state.resolveCalls).toHaveLength(0);
  });
});
