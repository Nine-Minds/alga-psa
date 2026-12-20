const { hasCitus, isDistributed } = require('./citusDistribution.cjs');

async function installUserInvitationEmailCompatibility(knex) {
  await knex.transaction(async (trx) => {
    if (await hasCitus(trx) && await isDistributed(trx, 'user_invitations')) {
      // Citus propagates this trigger to the shards. It only fills a field on
      // the inserted row and neither changes the distribution key nor reads
      // or writes another row.
      await trx.raw('SET LOCAL citus.enable_unsafe_triggers = on');
    }

    // Match the whitespace set used by String.trim() in the application.
    await trx.raw(String.raw`
      CREATE OR REPLACE FUNCTION fill_user_invitation_email_normalized()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.email_normalized IS NULL THEN
          NEW.email_normalized := lower(btrim(NEW.email,
            U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'));
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await trx.raw(`
      CREATE OR REPLACE TRIGGER fill_user_invitation_email_normalized
      BEFORE INSERT ON user_invitations
      FOR EACH ROW EXECUTE FUNCTION fill_user_invitation_email_normalized()
    `);
  });
}

module.exports = { installUserInvitationEmailCompatibility };
