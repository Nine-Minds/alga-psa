import { flushAfterCommitHooks } from '../../../../../packages/db/src/lib/afterCommit';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), userId = randomUUID();
const published = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/db', async importOriginal => ({ ...await importOriginal<any>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
  withTransaction: async (_db: any, fn: any) => { const result = await fn(fixture.db); await flushAfterCommitHooks(fixture.db); return result; },
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, hasPermission: async () => true }));
vi.mock('@alga-psa/tenancy/server', () => ({ persistTenantOnboardingProgress: vi.fn() }));
vi.mock('@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions', () => ({ saveTenantOnboardingProgress: vi.fn(), updateTenantOnboardingStatus: vi.fn() }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: vi.fn() }));
vi.mock('@alga-psa/core', () => ({ isValidEmail: () => false }));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({ createClient: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ createClientContact: vi.fn() }));
vi.mock('@alga-psa/licensing/server', () => ({ getLicenseUsage: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: published }));
vi.mock('@alga-psa/tickets/services/itilStandardsService', () => ({ ItilStandardsService: { handleItilConfiguration: vi.fn() } }));
import { configureTicketing } from '@alga-psa/onboarding/actions/onboarding-actions/onboardingActions';
import { createBoardCore } from '@alga-psa/tickets/services/boardLifecycle';

beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.function('gen_random_uuid', () => randomUUID());
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text DEFAULT (gen_random_uuid()), board_name text, description text,
      display_order integer, is_inactive integer, is_default integer, category_type text, priority_type text,
      default_assigned_to text, default_assigned_team_id text, default_priority_id text, manager_user_id text, sla_policy_id text,
      inbound_reply_reopen_enabled integer, inbound_reply_reopen_cutoff_hours integer, inbound_reply_reopen_status_id text,
      inbound_reply_ai_ack_suppression_enabled integer, enable_live_ticket_timer integer, client_portal_visible integer, use_client_default_contact_group integer, is_pinned integer);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, color text, order_number integer, item_type text,
      created_by text, created_at text, updated_at text, is_from_itil_standard integer, itil_priority_level integer);
    CREATE TABLE statuses (tenant text, status_id text, board_id text, status_type text);
    CREATE TABLE standard_statuses (standard_status_id text, item_type text, display_order integer, name text);
  `);
  published.mockClear();
});
afterEach(async () => fixture.close());

it('T194: a fresh wizard board sees manual priorities before creation and matches the settings create default', async () => {
  const result = await configureTicketing({ user_id: userId, user_type: 'internal' } as any, { tenant }, {
    boardName: 'Wizard board', supportEmail: '', categories: [],
    priorities: [{ priority_name: 'Later', order_number: 20 }, { priority_name: 'First', order_number: 10 }],
  } as any);
  expect(result.success).toBe(true);
  const wizard = await fixture.db('boards').where({ tenant }).first();
  const priority = await fixture.db('priorities').where({ tenant, priority_name: 'First' }).first();
  expect(wizard.default_priority_id).toBe(priority.priority_id);
  const settings = await createBoardCore(fixture.db as any, tenant, { userId }, { board_name: 'Settings board' } as any);
  expect(settings.default_priority_id).toBe(wizard.default_priority_id);
  expect(published.mock.calls[0][0].payload.changes.after.default_priority_id).toBe(priority.priority_id);
});
