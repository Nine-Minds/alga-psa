/**
 * Remember-device tokens are revoked by UserService password change and 2FA enable/disable
 * (F007: a token issued before the event must no longer skip TOTP). Isolated schema, dropped afterwards.
 */
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { describeWithDb } from '../../../test-utils/requireDb';

const fixture = vi.hoisted(() => ({ db: null as Knex | null }));
vi.mock('@alga-psa/auth', () => ({ verifyAuthenticator: () => true, withAuth: (fn: unknown) => fn, withOptionalAuth: (fn: unknown) => fn }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.db }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'new-hash', verifyPassword: async () => true }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishNonCatalogWorkflowEvent: async () => undefined }));

const { UserService } = await import('../../../../packages/users/src/services/UserService');
const { issueRememberDeviceToken, verifyRememberDeviceToken } = await import('../../../../packages/auth/src/lib/rememberDevice');
const describeDb = await describeWithDb();
const schema = `rd_svc_${randomUUID().replaceAll('-', '')}`;
const tenant = randomUUID();

describeDb('remember-device revocation via UserService', () => {
  let db: Knex;
  let admin: Knex;
  let service: any;

  beforeAll(async () => {
    const connection = {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN || 'postgres',
      database: process.env.DB_NAME_SERVER || 'postgres',
      application_name: schema,
    };
    admin = knex({ client: 'pg', connection });
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 4 } });
    fixture.db = db;
    await db.schema.createTable('users', (t) => {
      t.uuid('tenant'); t.uuid('user_id'); t.text('user_type'); t.text('hashed_password'); t.timestamp('updated_at');
      t.boolean('two_factor_enabled'); t.text('two_factor_secret');
      t.primary(['tenant', 'user_id']);
    });
    await db.schema.createTable('remember_device_tokens', (t) => {
      t.uuid('tenant').notNullable(); t.uuid('user_id').notNullable(); t.text('token_hash').notNullable();
      t.text('user_agent'); t.timestamp('created_at').defaultTo(db.fn.now()); t.timestamp('expires_at').notNullable();
      t.timestamp('last_used_at'); t.timestamp('revoked_at');
    });
    service = new UserService();
    service.getKnex = async () => ({ knex: db });
    service.logUserActivity = async () => undefined;
  });

  afterAll(async () => {
    await db?.destroy();
    if (admin) { await admin.schema.dropSchemaIfExists(schema, true); await admin.destroy(); }
  });

  const ctx = (userId: string) => ({ tenant, userId, user: { user_id: userId, tenant, user_type: 'internal' } }) as any;
  async function setup() {
    const userId = randomUUID();
    await db('users').insert({ tenant, user_id: userId, user_type: 'internal', hashed_password: 'old', two_factor_enabled: true, two_factor_secret: 'S' });
    const { token } = await issueRememberDeviceToken(db, { tenant, userId });
    expect(await verifyRememberDeviceToken(db, { tenant, userId, token })).toBe(true);
    return { userId, token };
  }

  it('changePassword revokes outstanding remember-device tokens', async () => {
    const { userId, token } = await setup();
    await service.changePassword({ current_password: 'old', new_password: 'Sup3rSecret!pw' } as any, ctx(userId));
    expect(await verifyRememberDeviceToken(db, { tenant, userId, token })).toBe(false);
  });

  it('disable2FA revokes outstanding remember-device tokens', async () => {
    const { userId, token } = await setup();
    await service.disable2FA(userId, ctx(userId));
    expect(await verifyRememberDeviceToken(db, { tenant, userId, token })).toBe(false);
  });

  it('enable2FA (re-enrollment with a new secret) revokes outstanding remember-device tokens', async () => {
    const { userId, token } = await setup();
    await service.enable2FA(userId, 'NEWSECRET', '123456', ctx(userId));
    expect(await verifyRememberDeviceToken(db, { tenant, userId, token })).toBe(false);
  });
});
