/**
 * ApiClientController billing profile handlers: malformed path ids are a 400 before any query runs,
 * and the permission check comes first so an unauthorised caller learns nothing about id shape.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const svc = vi.hoisted(() => ({
  listBillingProfiles: vi.fn(),
  getBillingProfile: vi.fn(),
  createBillingProfile: vi.fn(),
  updateBillingProfile: vi.fn(),
  deleteBillingProfile: vi.fn(),
}));

vi.mock('@/lib/api/services/ClientService', () => ({
  ClientService: class { constructor() { Object.assign(this, svc); } },
}));
vi.mock('@/lib/api/services/ContactService', () => ({ ContactService: class {} }));
vi.mock('server/src/lib/db', () => ({ runWithTenant: (_t: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/db', () => ({ runWithTenant: (_t: string, fn: () => unknown) => fn() }));

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';
import { ForbiddenError } from '@/lib/api/middleware/apiMiddleware';

const A = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const url = (path: string) => new NextRequest(`http://localhost/api/v1/clients/${path}`);
const send = (method: string, path: string, body?: unknown) => new NextRequest(
  `http://localhost/api/v1/clients/${path}`,
  { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
);

let allow = true;
beforeEach(() => {
  allow = true;
  svc.listBillingProfiles.mockReset().mockResolvedValue([]);
  svc.getBillingProfile.mockReset().mockResolvedValue({ billing_profile_id: P });
  svc.createBillingProfile.mockReset().mockResolvedValue({ billing_profile_id: P });
  svc.updateBillingProfile.mockReset().mockResolvedValue({ billing_profile_id: P });
  svc.deleteBillingProfile.mockReset().mockResolvedValue(undefined);
  vi.spyOn(ApiClientController.prototype as any, 'authenticate')
    .mockImplementation(async (req: any) => Object.assign(req, { context: { tenant: 't1', userId: 'u1' } }));
  vi.spyOn(ApiClientController.prototype as any, 'checkPermission').mockImplementation(async () => {
    if (!allow) throw new ForbiddenError('Permission denied: Cannot read client');
  });
});

describe('billing profile handlers: path id validation', () => {
  it('400s a malformed client id on list without querying', async () => {
    const res = await new ApiClientController().listBillingProfiles()(url('not-a-uuid/billing-profiles'));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('Invalid client ID format');
    expect(svc.listBillingProfiles).not.toHaveBeenCalled();
  });

  it('400s a malformed profile id or client id on get without querying', async () => {
    const bad = await new ApiClientController().getBillingProfile()(url(`${A}/billing-profiles/not-a-uuid`));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toBe('Invalid billing profile ID format');
    const badClient = await new ApiClientController().getBillingProfile()(url(`nope/billing-profiles/${P}`));
    expect(badClient.status).toBe(400);
    expect(svc.getBillingProfile).not.toHaveBeenCalled();
  });

  it('checks permission before validating ids (403 wins over 400)', async () => {
    allow = false;
    const res = await new ApiClientController().getBillingProfile()(url(`${A}/billing-profiles/not-a-uuid`));
    expect(res.status).toBe(403);
  });

  it('passes well-formed ids through to the service', async () => {
    const res = await new ApiClientController().getBillingProfile()(url(`${A}/billing-profiles/${P}`));
    expect(res.status).toBe(200);
    expect(svc.getBillingProfile).toHaveBeenCalledWith(A, P, expect.anything());
    const list = await new ApiClientController().listBillingProfiles()(url(`${A}/billing-profiles`));
    expect(list.status).toBe(200);
    expect(svc.listBillingProfiles).toHaveBeenCalledWith(A, expect.anything());
  });
});

describe('billing profile write handlers', () => {
  const create = (body: unknown) =>
    new ApiClientController().createBillingProfile()(send('POST', `${A}/billing-profiles`, body));
  const update = (body: unknown) =>
    new ApiClientController().updateBillingProfile()(send('PATCH', `${A}/billing-profiles/${P}`, body));

  it('creates with settings and answers 201', async () => {
    const res = await create({ name: ' North ', bills_separately: true, billing_email: null });
    expect(res.status).toBe(201);
    expect(svc.createBillingProfile).toHaveBeenCalledWith(
      A, { name: 'North', bills_separately: true, billing_email: null }, expect.anything());
  });

  it('refuses unknown and invalid fields instead of ignoring them', async () => {
    for (const body of [
      {}, { name: '  ' }, { name: 'N', bill_separately: true }, { name: 'N', is_default: true },
      { name: 'N', billing_cycle: 'sometimes' }, { name: 'N', preferred_payment_method: 'barter' },
    ]) {
      expect((await create(body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [{}, { name: '' }, { client_id: A }, { bills_separately: null }]) {
      expect((await update(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(svc.createBillingProfile).not.toHaveBeenCalled();
    expect(svc.updateBillingProfile).not.toHaveBeenCalled();
  });

  it('passes only the sent fields on update, null included', async () => {
    const res = await update({ is_default: true, po_number: null });
    expect(res.status).toBe(200);
    expect(svc.updateBillingProfile).toHaveBeenCalledWith(A, P, { is_default: true, po_number: null }, expect.anything());
  });

  it('answers a delete with 204 and no body', async () => {
    const res = await new ApiClientController().deleteBillingProfile()(send('DELETE', `${A}/billing-profiles/${P}`));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('asks for client:update before reading the body', async () => {
    allow = false;
    expect((await create({ nonsense: true })).status).toBe(403);
    expect((ApiClientController.prototype as any).checkPermission).toHaveBeenCalledWith(expect.anything(), 'update');
  });
});
