/**
 * REST invoice copy recipients: the controller's client permission, id and body checks, and the OpenAPI
 * routes. The service's billing permission and what the lists do against a real schema are covered in invoiceCopyRecipients.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const svc = vi.hoisted(() => ({
  getInvoiceCopyRecipients: vi.fn(),
  setInvoiceCopyRecipients: vi.fn(),
  getBillingProfileInvoiceCopyRecipients: vi.fn(),
  setBillingProfileInvoiceCopyRecipients: vi.fn(),
}));

vi.mock('@/lib/api/services/ClientService', () => ({ ClientService: class { constructor() { Object.assign(this, svc); } } }));
vi.mock('@/lib/api/services/ContactService', () => ({ ContactService: class {} }));
vi.mock('server/src/lib/db', () => ({ runWithTenant: (_tenant: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/db', () => ({ runWithTenant: (_tenant: string, fn: () => unknown) => fn() }));

import { ApiClientController } from '@/lib/api/controllers/ApiClientController';
import { ForbiddenError } from '@/lib/api/middleware/apiMiddleware';
import { buildBaseRegistry } from '../../../lib/api/openapi';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const PROFILE = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';

let denied: string | null = null;
const controller = () => new ApiClientController();
const request = (path: string, body?: unknown) =>
  new NextRequest(`http://localhost/api/v1/clients/${path}`, body === undefined
    ? {}
    : { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  denied = null;
  for (const method of Object.values(svc)) method.mockReset().mockResolvedValue({ recipients: [] });
  vi.spyOn(ApiClientController.prototype as any, 'authenticate')
    .mockImplementation(async (req: any) => Object.assign(req, { context: { tenant: 't1', userId: 'u1' } }));
  vi.spyOn(ApiClientController.prototype as any, 'checkPermission').mockImplementation(async (_req: any, action: any) => {
    if (action === denied) throw new ForbiddenError(`Permission denied: Cannot ${action} client`);
  });
});

describe('invoice copy recipients controller', () => {
  it('reads and replaces the client list', async () => {
    expect((await controller().getInvoiceCopyRecipients()(request(`${CLIENT}/invoice-copy-recipients`))).status).toBe(200);
    expect(svc.getInvoiceCopyRecipients).toHaveBeenCalledWith(CLIENT, expect.anything());

    const recipients = [{ contact_name_id: CONTACT, contact_email_address: null }, { email: 'books@firm.test', name: 'Books' }];
    const res = await controller().setInvoiceCopyRecipients()(request(`${CLIENT}/invoice-copy-recipients`, { recipients }));
    expect(res.status).toBe(200);
    expect(svc.setInvoiceCopyRecipients).toHaveBeenCalledWith(CLIENT, recipients, expect.anything());
  });

  it('reads and replaces a profile list with its no-copies switch', async () => {
    const path = `${CLIENT}/billing-profiles/${PROFILE}/invoice-copy-recipients`;
    expect((await controller().getBillingProfileInvoiceCopyRecipients()(request(path))).status).toBe(200);
    expect(svc.getBillingProfileInvoiceCopyRecipients).toHaveBeenCalledWith(CLIENT, PROFILE, expect.anything());

    const body = { recipients: [], no_copies: true };
    expect((await controller().setBillingProfileInvoiceCopyRecipients()(request(path, body))).status).toBe(200);
    expect(svc.setBillingProfileInvoiceCopyRecipients).toHaveBeenCalledWith(CLIENT, PROFILE, body, expect.anything());
  });

  it('needs client read to see a list and client update to change it', async () => {
    const path = `${CLIENT}/billing-profiles/${PROFILE}/invoice-copy-recipients`;
    denied = 'read';
    expect((await controller().getInvoiceCopyRecipients()(request(`${CLIENT}/invoice-copy-recipients`))).status).toBe(403);
    expect((await controller().getBillingProfileInvoiceCopyRecipients()(request(path))).status).toBe(403);
    denied = 'update';
    const body = { recipients: [] };
    expect((await controller().setInvoiceCopyRecipients()(request(`${CLIENT}/invoice-copy-recipients`, body))).status).toBe(403);
    expect((await controller().setBillingProfileInvoiceCopyRecipients()(request(path, body))).status).toBe(403);
    for (const method of Object.values(svc)) expect(method).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing list', {}],
    ['no_copies on the client list', { recipients: [], no_copies: true }],
    ['an unknown key', { recipients: [{ email: 'a@b.test', role: 'cc' }] }],
    ['a contact id that is not a UUID', { recipients: [{ contact_name_id: 'nope' }] }],
    ['more than ten', { recipients: Array.from({ length: 11 }, (_, index) => ({ email: `p${index}@b.test` })) }],
  ])('400s %s without saving', async (_label, body) => {
    const res = await controller().setInvoiceCopyRecipients()(request(`${CLIENT}/invoice-copy-recipients`, body));
    expect(res.status).toBe(400);
    expect(svc.setInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('400s malformed path ids', async () => {
    expect((await controller().getInvoiceCopyRecipients()(request('nope/invoice-copy-recipients'))).status).toBe(400);
    expect((await controller().getBillingProfileInvoiceCopyRecipients()(
      request(`${CLIENT}/billing-profiles/nope/invoice-copy-recipients`))).status).toBe(400);
  });
});

describe('invoice copy recipients OpenAPI', () => {
  it('documents GET and PUT for both scopes with the client and billing permissions they need', () => {
    const doc = buildBaseRegistry().buildDocument({ title: 't', version: 'test', edition: 'ee' }) as any;
    for (const path of [
      '/api/v1/clients/{id}/invoice-copy-recipients',
      '/api/v1/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients',
    ]) {
      expect(Object.keys(doc.paths[path])).toEqual(['get', 'put']);
      expect(doc.paths[path].get.extensions['x-rbac-resource']).toBe('client');
      expect(doc.paths[path].get.extensions['x-rbac-action']).toBe('read');
      expect(doc.paths[path].put.extensions['x-rbac-action']).toBe('update');
      for (const [method, action] of [['get', 'read'], ['put', 'update']]) {
        expect(doc.paths[path][method].description).toContain(`Requires client:${action} and billing:${action}.`);
      }
      expect(doc.paths[path].put.requestBody).toBeTruthy();
      expect(Object.keys(doc.paths[path].put.responses)).toEqual(expect.arrayContaining(['200', '400', '401', '403', '404']));
    }
  });
});
