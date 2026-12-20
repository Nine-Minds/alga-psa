import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { expect } from 'vitest';

type Migration = { up(db: Knex): Promise<void>; down(db: Knex): Promise<void> };

export async function addPreExistingNormalizedSchema(db: Knex) {
  await db.schema.alterTable('user_invitations', (table) => {
    table.text('email_normalized').notNullable();
    table.uuid('invited_user_id').nullable();
  });
  await db.raw('CREATE INDEX idx_user_invitations_email_normalized ON user_invitations (tenant, email_normalized)');
}

function schema(db: Knex) {
  return db.raw(`
    SELECT attname, attnotnull
    FROM pg_attribute
    WHERE attrelid = 'user_invitations'::regclass AND attnum > 0 AND NOT attisdropped
    ORDER BY attname
  `).then(({ rows }) => rows);
}

function indexes(db: Knex) {
  return db.raw(`
    SELECT indexrelid, pg_get_indexdef(indexrelid) AS definition FROM pg_index
    WHERE indrelid = 'user_invitations'::regclass ORDER BY indexrelid
  `).then(({ rows }) => rows);
}

const normalizedIndex = /idx_user_invitations_email_normalized.*\(tenant, email_normalized\)/;

export async function verifyInvitationWriters(
  db: Knex,
  tenant: string,
  otherTenant: string,
  stage: string,
  keyAvailable: boolean,
) {
  const email = ` \t${stage}.InVITe@Example.test \u00a0`;
  const emailNormalized = email.trim().toLowerCase();
  const invitationId = randomUUID();
  const fields = {
    email, first_name: 'Historical', last_name: 'Invite', role_id: randomUUID(),
    expires_at: db.raw("now() + interval '24 hours'"),
  };
  const ordinary = {
    ...fields, tenant, token: randomUUID(),
    metadata: { created_by: randomUUID(), invited_by_name: 'Inviter' },
  };
  const provisioning = {
    ...fields, tenant: otherTenant, token: randomUUID(), invitation_id: invitationId,
    metadata: {
      co_managed_initial_admin: true, co_managed_relationship_id: randomUUID(),
      sponsor_tenant: tenant, invited_by_user_id: randomUUID(),
    },
  };
  const [inserted] = await db('user_invitations').insert(ordinary).returning('invitation_id');
  await db('user_invitations').insert(provisioning);

  const verifyLookups = async (normalized: boolean) => {
    const key = normalized ? { email_normalized: emailNormalized } : { email };
    expect(await db('user_invitations').where({ tenant, ...key })).toMatchObject([
      { invitation_id: inserted.invitation_id, email, token: ordinary.token, metadata: ordinary.metadata },
    ]);
    expect(await db('user_invitations').where({ tenant: otherTenant, ...key })).toMatchObject([
      { invitation_id: invitationId, email, token: provisioning.token, metadata: provisioning.metadata },
    ]);
  };
  await verifyLookups(keyAvailable);
  return () => verifyLookups(true);
}

export async function verifyInvitationMigrationLifecycle({
  db, migration, compatibility, tenant, otherTenant, preExisting, verifyShards,
}: {
  db: Knex;
  migration: Migration;
  compatibility: Migration;
  tenant: string;
  otherTenant: string;
  preExisting: boolean;
  verifyShards?: () => Promise<void>;
}) {
  if (preExisting) await addPreExistingNormalizedSchema(db);
  const email = '  Before.Upgrade@Example.test  ';
  const emailNormalized = email.trim().toLowerCase();
  const original = {
    tenant, email, first_name: 'Before', last_name: 'Upgrade', token: randomUUID(),
    expires_at: db.raw("now() + interval '24 hours'"),
  };
  const [seeded] = await db('user_invitations').insert({
    ...original, ...(preExisting ? { email_normalized: emailNormalized } : {}),
  }).returning('invitation_id');
  const findOriginal = () => db('user_invitations').where({ tenant, invitation_id: seeded.invitation_id }).first();
  const beforeColumns = await schema(db);
  const beforeIndexes = await indexes(db);
  expect(beforeColumns.find((column) => column.attname === 'email_normalized')).toEqual(
    preExisting ? { attname: 'email_normalized', attnotnull: true } : undefined,
  );
  expect(beforeIndexes.some(({ definition }) => normalizedIndex.test(definition))).toBe(preExisting);
  expect(await findOriginal()).toMatchObject({ email, token: original.token });
  if (preExisting) await verifyShards?.();
  const beforeLookups = preExisting ? undefined
    : await verifyInvitationWriters(db, tenant, otherTenant, 'Before migration', false);

  const verifySchemaAndData = async () => {
    expect(await schema(db)).toEqual(expect.arrayContaining([
      ...beforeColumns, { attname: 'email_normalized', attnotnull: true },
    ]));
    const migrationIndexes = await indexes(db);
    expect(migrationIndexes).toEqual(expect.arrayContaining(beforeIndexes));
    expect(migrationIndexes.some(({ definition }) => normalizedIndex.test(definition))).toBe(true);
    expect(await findOriginal()).toMatchObject({ email, email_normalized: emailNormalized, token: original.token });
    await verifyShards?.();
  };

  await migration.up(db);
  await verifySchemaAndData();
  await beforeLookups?.();
  // The original migration must bridge writes before the follow-up can run.
  const mixedLookups = await verifyInvitationWriters(db, tenant, otherTenant, 'Mixed', true);
  await compatibility.up(db);
  await db('user_invitations').insert({
    ...original, token: randomUUID(), email: 'Current@Example.test', email_normalized: 'current@example.test',
  });
  expect(await db('user_invitations').where({ tenant, email_normalized: 'current@example.test' }).first())
    .toMatchObject({ email: 'Current@Example.test' });

  await compatibility.down(db);
  await migration.down(db);
  await verifySchemaAndData();
  const rollbackLookups = await verifyInvitationWriters(db, tenant, otherTenant, 'Rollback', true);

  await migration.up(db);
  await compatibility.up(db);
  await verifySchemaAndData();
  await mixedLookups();
  await rollbackLookups();
}
