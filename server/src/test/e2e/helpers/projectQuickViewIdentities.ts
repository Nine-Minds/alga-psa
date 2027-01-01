import { randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { hashPassword } from '@alga-psa/core/encryption';

const permissionSets = {
  authorized: ['project:read', 'client:read', 'client:update', 'contact:read', 'ticket:read', 'ticket:create', 'user:read'],
  readonly: ['project:read', 'client:read', 'contact:read'],
  redacted: ['project:read', 'client:read', 'client:update', 'contact:read', 'ticket:read', 'ticket:create', 'user:read'],
  noclient: ['project:read'],
  maskedProjectClient: ['project:read', 'client:read'],
  unrestricted: ['project:read', 'client:read', 'contact:read'],
} as const;

export type QuickViewScenario = keyof typeof permissionSets;
type Identity = { userId: string; roleId: string; email: string };

export function createQuickViewFixtureNames() {
  const runName = `QuickView3048-${randomUUID().replaceAll('-', '')}`;
  return {
    runName,
    allowedClient: `${runName} Allowed Client`,
    excludedClient: `${runName} Excluded Client`,
    savedClient: `${runName} Saved Client`,
    redactedSavedClient: `${runName} Redacted Saved Client`,
  };
}

export async function setupQuickViewIdentities(
  db: Knex,
  tenant: string,
  prepareScenario: (trx: Knex.Transaction, identities: Record<QuickViewScenario, Identity>) => Promise<void>,
) {
  const identities = {} as Record<QuickViewScenario, Identity>;
  await db.transaction(async (trx) => {
    const permissions = await trx('permissions').where({ tenant, msp: true })
      .select('permission_id', 'resource', 'action');
    const byName = new Map(permissions.map((permission) => [`${permission.resource}:${permission.action}`, permission.permission_id]));

    for (const [scenario, names] of Object.entries(permissionSets) as Array<[QuickViewScenario, readonly string[]]>) {
      const userId = randomUUID();
      const roleId = randomUUID();
      const username = `quickview-${userId}`;
      const email = `${username}@example.test`;
      const grants = names.map((name) => {
        const permission_id = byName.get(name);
        if (!permission_id) throw new Error(`Missing MSP fixture permission ${name}`);
        return { tenant, role_id: roleId, permission_id };
      });
      const hashedPassword = await hashPassword(randomBytes(32).toString('base64url'));
      await trx('roles').insert({ tenant, role_id: roleId, role_name: username, msp: true, client: false });
      await trx('users').insert({
        tenant, user_id: userId, username, email, first_name: 'Quick View', last_name: scenario,
        user_type: 'internal', is_inactive: false, auth_method: 'password', hashed_password: hashedPassword,
      });
      await trx('user_preferences').insert({ tenant, user_id: userId, setting_name: 'locale', setting_value: JSON.stringify('en') });
      await trx('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
      await trx('role_permissions').insert(grants);
      identities[scenario] = { userId, roleId, email };
    }
    await prepareScenario(trx, identities);
  });

  return {
    identities,
    async cleanup() {
      const userIds = Object.values(identities).map(({ userId }) => userId);
      const roleIds = Object.values(identities).map(({ roleId }) => roleId);
      await db.transaction(async (trx) => {
        // Tickets may reference their creator. Keep the inactive user record for that history.
        await trx('users').where({ tenant }).whereIn('user_id', userIds).update({ is_inactive: true });
        await trx('sessions').where({ tenant }).whereIn('user_id', userIds).delete();
        await trx('authorization_bundle_assignments').where({ tenant, target_type: 'user' }).whereIn('target_id', userIds).delete();
        await trx('user_roles').where({ tenant }).whereIn('user_id', userIds).whereIn('role_id', roleIds).delete();
      });
    },
  };
}
