import { grantUserPermissions } from '../../../test-utils/rbacTestHelpers';
/**
 * T310 — `ee/plans/2026-11-21-itil-remediation`, F150 (`writers-update`).
 *
 * `PUT /api/v1/tickets/{id}` through the real `TicketService.update`: a patch that names a category
 * and no subcategory. The stored subcategory belongs to the category the ticket is leaving, and the
 * caller did not choose it, so it is cleared with the move instead of refusing the write — while a
 * patch that names both halves and they do not fit is still refused against the subcategory.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
const userRef = vi.hoisted(() => ({ user: null as any }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

// BaseService imports createTenantKnex from the internal tenant module, not the barrel.
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(userRef.user, { tenant: dbRef.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: vi.fn(() => ({ publish: vi.fn() })),
  ServerEventPublisher: class {},
}));

vi.mock('@alga-psa/analytics', () => ({
  captureAnalytics: vi.fn(),
  ServerAnalyticsTracker: class {},
  analytics: { capture: vi.fn() },
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

import { tenantDb } from '@alga-psa/db';
import { TicketService } from '../../lib/api/services/TicketService';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  cleanupItilSecondBoardFixture,
  createItilSecondBoardFixture,
  type ItilSecondBoardFixture,
} from './fixtures/itilSecondBoardFixture';

const HOOK_TIMEOUT = 240_000;

let db: Knex;
let fixture: ItilSecondBoardFixture;

function tt(table: string) {
  return tenantDb(db, fixture.tenantId).table(table);
}

describe('REST ticket update — a category without a subcategory (integration)', () => {
  const serviceContext = () => ({ tenant: fixture.tenantId, userId: fixture.userId, user: userRef.user }) as any;

  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    db = await createTestDbConnection({ runSeeds: false });
    fixture = await createItilSecondBoardFixture(db);
    await grantUserPermissions(db, fixture.tenantId, fixture.userId, [{ resource: 'ticket', action: 'read' }, { resource: 'ticket', action: 'update' }]);
    dbRef.knex = db;
    dbRef.tenant = fixture.tenantId;
    userRef.user = {
      user_id: fixture.userId,
      user_type: 'internal',
      tenant: fixture.tenantId,
      first_name: 'Rule',
      last_name: 'Prover',
    };
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (fixture) await cleanupItilSecondBoardFixture(db, fixture.tenantId).catch(() => undefined);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  /** A pair of standard categories of `ITIL Two`, with a child of the first. */
  async function categories() {
    const rows = await tt('categories')
      .where({ board_id: fixture.boards.itilTwo })
      .whereNotNull('standard_category_id')
      .select('category_id', 'parent_category');
    const child = rows.find((row: any) => row.parent_category)!;
    const parentId = child.parent_category as string;
    const otherParentId = rows.find((row: any) => !row.parent_category && row.category_id !== parentId)!
      .category_id as string;
    return { parentId, childId: child.category_id as string, otherParentId };
  }

  async function insertTicket(categoryId: string, subcategoryId: string): Promise<string> {
    const ticketId = randomUUID();
    await tt('tickets').insert({
      tenant: fixture.tenantId,
      ticket_id: ticketId,
      ticket_number: `REST-${ticketId.slice(0, 8)}`,
      title: 'REST category move',
      board_id: fixture.boards.itilTwo,
      status_id: fixture.statuses.itilTwo,
      priority_id: fixture.itilPriorityIds[3],
      category_id: categoryId,
      subcategory_id: subcategoryId,
      client_id: fixture.clientId,
      entered_by: fixture.userId,
      entered_at: new Date().toISOString(),
    });
    return ticketId;
  }

  it('T310: moves the category, clears the subcategory and keeps refusing a named pair that does not fit', async () => {
    const { parentId, childId, otherParentId } = await categories();
    const ticketId = await insertTicket(parentId, childId);
    const service = new TicketService();

    const updated: any = await service.update(ticketId, { category_id: otherParentId } as any, serviceContext());
    expect(updated.category_id).toBe(otherParentId);
    expect(updated.subcategory_id ?? null).toBeNull();

    const stored = await tt('tickets').where({ ticket_id: ticketId }).first('category_id', 'subcategory_id', 'title');
    expect(stored).toMatchObject({ category_id: otherParentId, subcategory_id: null, title: 'REST category move' });

    // The caller's own mismatched pair is still refused, against the subcategory.
    const refused = await service
      .update(ticketId, { category_id: otherParentId, subcategory_id: childId } as any, serviceContext())
      .catch((error: any) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(JSON.stringify((refused as any).details ?? refused.message)).toContain('subcategory_id');
  }, HOOK_TIMEOUT);
});
