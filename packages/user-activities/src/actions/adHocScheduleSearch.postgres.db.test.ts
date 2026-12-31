import knex, { type Knex } from 'knex';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyAdHocScheduleSearch } from './adHocScheduleSearch';

let db: Knex;

beforeAll(async () => {
  if (!process.env.CI) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
    const readSecret = (name: string) => {
      try { return fs.readFileSync(path.join(root, 'secrets', name), 'utf8').trim(); } catch { return undefined; }
    };
    process.env.DB_HOST ||= '127.0.0.1';
    process.env.DB_PORT ||= '5472';
    process.env.DB_USER_SERVER ||= 'app_user';
    process.env.DB_PASSWORD_SERVER ||= readSecret('db_password_server') || 'postpass123';
    process.env.DB_NAME_SERVER ||= process.env.TEST_DB_NAME || 'test_database';
  }
  const database = process.env.DB_NAME_SERVER || process.env.TEST_DB_NAME;
  if (!database || !/(^|_)test(_|$)/i.test(database)) {
    throw new Error('Schedule search PostgreSQL coverage requires a disposable test database');
  }
  db = knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_SERVER || process.env.DB_USER_ADMIN || 'app_user',
      password: process.env.DB_PASSWORD_SERVER || process.env.DB_PASSWORD_ADMIN,
      database,
    },
    pool: { min: 0, max: 2 },
  });
  await db.raw('select 1');
});

afterAll(async () => { await db?.destroy(); });

describe('ad-hoc schedule search on PostgreSQL', () => {
  it('matches normal text and treats %, _ and backslash as literal characters', async () => {
    await db.transaction(async (trx) => {
      await trx.raw('CREATE TEMP TABLE schedule_search_probe (title text, notes text) ON COMMIT DROP');
      await trx('schedule_search_probe').insert([
        { title: 'Quarterly maintenance', notes: 'Routine access' },
        { title: '100% uptime', notes: 'Service promise' },
        { title: 'rack_7', notes: 'Underscore label' },
        { title: 'path\\segment', notes: 'Windows path' },
        { title: '100X uptime', notes: 'Wildcard decoy' },
        { title: 'rackA7', notes: 'Wildcard decoy' },
        { title: 'pathXsegment', notes: 'Wildcard decoy' },
      ]);

      const searchTitles = async (search: string) => {
        const rows = await applyAdHocScheduleSearch(trx('schedule_search_probe as se'), search)
          .select('se.title')
          .orderBy('se.title');
        return rows.map((row: { title: string }) => row.title);
      };

      expect(await searchTitles('MAINTENANCE')).toEqual(['Quarterly maintenance']);
      expect(await searchTitles('%')).toEqual(['100% uptime']);
      expect(await searchTitles('_')).toEqual(['rack_7']);
      expect(await searchTitles('\\')).toEqual(['path\\segment']);
    });
  });
});
