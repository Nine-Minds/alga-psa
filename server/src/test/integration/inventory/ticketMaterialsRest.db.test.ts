// @vitest-environment node
import { randomUUID } from 'node:crypto';
import knexFactory, { type Knex } from 'knex';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiTicketController } from '@/lib/api/controllers/ApiTicketController';
import type { AuthorizationEvaluationInput } from '@alga-psa/authorization/kernel';
import { createBundleNarrowingProvider } from '@alga-psa/authorization/bundles/narrowingProvider';
import { createAuthorizationKernelWithDefaultRbac } from '@alga-psa/authorization/adapters/rbac';
import { BuiltinAuthorizationKernelProvider } from '@alga-psa/authorization/kernel';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';

vi.mock('server/src/lib/authorization/kernel', async (importOriginal) => ({
  ...await importOriginal<typeof import('server/src/lib/authorization/kernel')>(),
  getAuthorizationKernel: () => createAuthorizationKernelWithDefaultRbac({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: {
      evaluateNarrowing: (input: AuthorizationEvaluationInput) =>
        createBundleNarrowingProvider(input.knex!).evaluateNarrowing(input),
    },
  }),
}));

describe('T016 ticket material REST mutation', () => {
  it('enforces update scope, strips client attribution from the request and consumes stock for the owning client', async () => {
    const db = knexFactory({ client: 'pg', connection: getInventoryTestDatabaseConnection() });
    const tenant = await createInventoryTestTenant(db);
    const trx = await db.transaction();
    try {
      const user = await trx('users').where({ tenant }).first();
      const ticket = await trx('tickets').where({ tenant }).first();
      const foreignClient = randomUUID();
      await trx('clients').insert({ tenant, client_id: foreignClient, client_name: 'Another client' });
      const role_id = randomUUID();
      await trx('roles').insert({ tenant, role_id, role_name: 'REST material technician', msp: true, client: false });
      await trx('user_roles').insert({ tenant, role_id, user_id: user.user_id });
      for (const action of ['read', 'update']) {
        const permission_id = randomUUID();
        await trx('permissions').insert({ tenant, permission_id, resource: 'ticket', action, msp: true, client: false });
        await trx('role_permissions').insert({ tenant, role_id, permission_id });
      }
      const bundle_id = randomUUID();
      const revision_id = randomUUID();
      await trx('authorization_bundles').insert({ tenant, bundle_id, bundle_key: 'rest-material', name: 'REST material scope', status: 'active', is_system: false });
      await trx('authorization_bundle_revisions').insert({ tenant, bundle_id, revision_id, revision_number: 1, lifecycle_state: 'published' });
      await trx('authorization_bundles').where({ tenant, bundle_id }).update({ published_revision_id: revision_id });
      const updateScope = trx('authorization_bundle_rules').where({ tenant, bundle_id, revision_id });
      await trx('authorization_bundle_rules').insert({
        tenant, bundle_id, revision_id, resource_type: 'ticket', action: 'update', template_key: 'selected_clients',
        effect: 'narrow', config: { selectedClientIds: [foreignClient] }, position: 0,
      });
      await trx('authorization_bundle_assignments').insert({ tenant, bundle_id, target_type: 'user', target_id: user.user_id, status: 'active' });
      const service_id = randomUUID();
      const { id: custom_service_type_id } = await trx('service_types').where({ tenant }).first();
      const { location_id } = await trx('stock_locations').where({ tenant, is_default: true }).first();
      await trx('service_catalog').insert({
        tenant, service_id, custom_service_type_id, service_name: 'REST material', item_kind: 'product',
        billing_method: 'fixed', default_rate: 100, unit_of_measure: 'each',
      });
      await trx('product_inventory_settings').insert({ tenant, service_id, track_stock: true, default_location_id: location_id });
      await trx('stock_levels').insert({ tenant, service_id, location_id, quantity_on_hand: 3 });
      const controller = new ApiTicketController() as any;
      // Supply an authenticated API principal and a rollback-only DB connection.
      // The controller's validation, authorization kernel, service and inventory queries all run normally.
      controller.authenticate = async (request: NextRequest) => Object.assign(request, {
        context: { tenant, user, userId: user.user_id },
      });
      controller.checkPermission = async () => undefined;
      controller.runWithApiKeyContext = (_req: NextRequest, work: () => Promise<unknown>) => work();
      controller.ticketService.getKnex = async () => ({ knex: trx, tenant });
      const post = () => controller.addMaterial()(new NextRequest(
        `http://localhost/api/v1/tickets/${ticket.ticket_id}/materials`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ service_id, quantity: 1, rate: 100, currency_code: 'usd', client_id: foreignClient }),
        },
      ));
      const denied = await post();
      expect(denied.status).toBe(403);
      expect(await trx('ticket_materials').where({ tenant, service_id })).toEqual([]);
      expect(await trx('stock_movements').where({ tenant, service_id })).toEqual([]);
      expect(await trx('stock_levels').where({ tenant, service_id }).first()).toHaveProperty('quantity_on_hand', 3);

      await updateScope.update({ config: { selectedClientIds: [ticket.client_id] } });
      const allowed = await post();
      expect(allowed.status).toBe(201);
      const { data: material } = await allowed.json();
      expect(material).toMatchObject({ ticket_id: ticket.ticket_id, client_id: ticket.client_id });
      expect(await trx('ticket_materials').where({ tenant, service_id }).first()).toHaveProperty('client_id', ticket.client_id);
      expect(await trx('stock_movements').where({ tenant, service_id, movement_type: 'consume' }).first())
        .toHaveProperty('source_doc_id', material.ticket_material_id);

      // Insufficient stock without inventory:read redacts counts from 400 message
      const postShort = () => controller.addMaterial()(new NextRequest(
        `http://localhost/api/v1/tickets/${ticket.ticket_id}/materials`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ service_id, quantity: 99, rate: 100, currency_code: 'usd' }),
        },
      ));
      const shortNoRead = await postShort();
      expect(shortNoRead.status).toBe(400);
      const noReadBody = await shortNoRead.json();
      expect(noReadBody.error.details[0].message).not.toMatch(/\d/);

      // Grant inventory:read -> detailed message with counts is returned
      const invPermId = randomUUID();
      await trx('permissions').insert({ tenant, permission_id: invPermId, resource: 'inventory', action: 'read', msp: true, client: false });
      await trx('role_permissions').insert({ tenant, role_id, permission_id: invPermId });
      const shortWithRead = await postShort();
      expect(shortWithRead.status).toBe(400);
      const withReadBody = await shortWithRead.json();
      expect(withReadBody.error.details[0].message).toMatch(/\d/);
    } finally {
      await trx.rollback();
      await db.destroy();
    }
  });
});
