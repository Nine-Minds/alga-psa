import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ seatClient: null as string | null, served: true, servedSeat: false, asked: [] as string[] }));
vi.mock('@alga-psa/core/capability', () => ({
  serves: vi.fn(async (capability: string) => {
    state.asked.push(capability);
    return { served: capability === 'co-managed-seat' ? state.servedSeat : state.served };
  }),
}));
vi.mock('./humanWork/seatAssigneeAudience', () => ({ liveSeatClientId: vi.fn(async () => state.seatClient) }));

import { audienceColumns, visibilityAudienceColumns } from './documentCreationAudience';
import { resolveToggleAudience, resolveWriterAudience } from './documentAudienceWriter';
import { CONTENT_AUDIENCES } from './contentAudience';

const db = {} as never;
const staff = { user_id: 'u-staff', user_type: 'internal' };
const portal = { user_id: 'u-portal', user_type: 'client' };

beforeEach(() => { state.seatClient = null; state.served = true; state.servedSeat = false; state.asked.length = 0; });

describe('the audience column pair', () => {
  it('always agrees: is_client_visible is (audience === requester)', () => {
    for (const audience of CONTENT_AUDIENCES) {
      const { is_client_visible, audience: stored } = audienceColumns(audience);
      expect(stored).toBe(audience);
      expect(is_client_visible).toBe(audience === 'requester');
    }
  });

  it('a system writer maps its boolean to requester or organization_private, never shared_it', () => {
    expect(visibilityAudienceColumns(true)).toMatchObject({ audience: 'requester', is_client_visible: true });
    expect(visibilityAudienceColumns(false)).toMatchObject({ audience: 'organization_private', is_client_visible: false });
  });
});

describe('boolean visibility toggles (resolveToggleAudience)', () => {
  it('true stores requester for every author kind', async () => {
    state.seatClient = 'client-1';
    for (const user of [staff, portal, { user_id: 'u-seat', user_type: 'internal' }]) {
      const r = await resolveToggleAudience(db, 't', user, true);
      expect(r.ok && r.columns).toMatchObject({ audience: 'requester', is_client_visible: true });
    }
  });

  it("false stores the author's default: staff organization_private", async () => {
    const r = await resolveToggleAudience(db, 't', staff, false);
    expect(r.ok && r.columns).toMatchObject({ audience: 'organization_private', is_client_visible: false });
    expect(state.asked).toEqual([]); // shared_it cannot be the result, so the capability is not asked
  });

  it("false stores the author's default: a seat technician's shared_it, still is_client_visible=false", async () => {
    state.seatClient = 'client-1';
    const r = await resolveToggleAudience(db, 't', staff, false);
    expect(r.ok && r.columns).toMatchObject({ audience: 'shared_it', is_client_visible: false });
    expect(state.asked).toContain('co-managed');
  });

  it('false in a tenant that cannot hold shared_it refuses a seat author rather than coercing', async () => {
    state.seatClient = 'client-1'; state.served = false; state.servedSeat = false;
    expect(await resolveToggleAudience(db, 't', staff, false)).toEqual({ ok: false, refusal: 'shared_it_unavailable' });
  });

  it('false by a portal user keeps today is_client_visible=false (organization_private, not the requester default)', async () => {
    const r = await resolveToggleAudience(db, 't', portal, false);
    expect(r.ok && r.columns).toMatchObject({ audience: 'organization_private', is_client_visible: false });
  });
});

describe('resolveWriterAudience', () => {
  it('asks the capability only when shared_it can result', async () => {
    await resolveWriterAudience(db, 't', staff, {});
    expect(state.asked).toEqual([]);
    await resolveWriterAudience(db, 't', staff, { folderAudience: 'shared_it' });
    expect(state.asked.length).toBeGreaterThan(0);
  });

  it('an explicit requester is stored as requester by a seat technician', async () => {
    state.seatClient = 'client-1';
    const r = await resolveWriterAudience(db, 't', staff, { explicit: 'requester' });
    expect(r.ok && r.columns).toMatchObject({ audience: 'requester', is_client_visible: true });
  });
});
