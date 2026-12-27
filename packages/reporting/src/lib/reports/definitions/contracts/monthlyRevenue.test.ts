import knex from 'knex';
import { describe, expect, it } from 'vitest';
import { QueryBuilder } from '../../builders/QueryBuilder';
import { contractRevenueReport } from './revenue';
import { contractExpirationReport } from './expiration';
import { effectiveBillingCadence } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { normalizeToMonthlyCents } from '@alga-psa/shared/billingClients/recurringMemberRate';

interface SqliteMemoryDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): { sum: number | null } | undefined;
    run(...params: unknown[]): unknown;
  };
  close(): void;
}

// Resolved at runtime through the same seam as packages/migration-sdk/src/sqlite.ts,
// because the repo pins @types/node@20, which carries no `node:sqlite` typings.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as {
  DatabaseSync: new (path: string) => SqliteMemoryDatabase;
};

// The expression uses portable numeric SQL. Execute the actual registered
// queries in memory, adapting only Postgres's typed DATE literal for SQLite.
const cases = [
  ['client', 'monthly', 'quarterly', 30000],
  ['client', 'quarterly', 'monthly', 90000],
  ['contract', 'quarterly', 'monthly', 30000],
  ['client', 'monthly', 'weekly', 389700],
  ['client', 'monthly', 'bi-weekly', 195000],
  ['client', 'monthly', 'semi_annually', 15000],
  ['client', 'monthly', 'bi_weekly', 195000],
  ['contract', 'annually', 'monthly', 7500],
  // Alias spellings the contract-cadence materializer admits to its sweep, so
  // the engine really does raise one invoice a year / half-year for them. The
  // hand-written fold this report used to carry folded only '_' to '-' and
  // valued them as monthly: 12x/6x what contractMonthlyValue reports.
  ['contract', 'annual', 'monthly', 7500],
  ['contract', 'semiannually', 'monthly', 15000],
  ['contract', 'semi-annual', 'monthly', 15000],
] as const;

for (const [report, metricId] of [
  [contractRevenueReport, 'total_monthly_revenue'],
  [contractExpirationReport, 'expiring_contracts_revenue'],
] as const) {
  describe(report.id, () => {
    it.each(cases)('%s cadence: authored %s, client %s yields %i monthly cents', (owner, frequency, cycle, expected) => {
      const db = new DatabaseSync(':memory:');
      const conn = knex({ client: 'pg' });
      try {
        db.exec(`
          CREATE TABLE client_contracts (tenant TEXT, contract_id TEXT, is_active INTEGER, start_date TEXT, end_date TEXT);
          CREATE TABLE contracts (tenant TEXT, contract_id TEXT, owner_client_id TEXT);
          CREATE TABLE contract_lines (tenant TEXT, contract_id TEXT, cadence_owner TEXT, billing_frequency TEXT, custom_rate NUMERIC, is_active INTEGER);
          CREATE TABLE clients (tenant TEXT, client_id TEXT, billing_cycle TEXT);
          INSERT INTO client_contracts VALUES ('tenant-a', 'contract', 1, '2027-01-01', '2027-03-01');
          INSERT INTO contracts VALUES ('tenant-a', 'contract', 'client');
        `);
        db.prepare('INSERT INTO clients VALUES (?, ?, ?)').run('tenant-a', 'client', cycle);
        db.prepare('INSERT INTO contract_lines VALUES (?, ?, ?, ?, ?, 1)').run('tenant-a', 'contract', owner, frequency, 90000);
        // Same ids in a different tenant must neither multiply nor affect revenue.
        db.exec(`INSERT INTO clients VALUES ('tenant-b', 'client', 'annually');
          INSERT INTO contracts VALUES ('tenant-b', 'contract', 'client');
          INSERT INTO contract_lines VALUES ('tenant-b', 'contract', 'client', 'monthly', 999999, 1);
          -- A removed line of the same contract bills nothing.
          INSERT INTO contract_lines VALUES ('tenant-a', 'contract', 'client', 'monthly', 50000, 0);`);
        const metric = report.metrics.find((entry) => entry.id === metricId)!;
        const query = QueryBuilder.build(conn as any, metric.query, {
          tenant: 'tenant-a', today: '2027-02-01', in_90_days: '2027-05-01',
        }).toSQL();
        const sql = query.sql.replace(/DATE '([^']+)'/g, "'$1'");
        const bindings = query.bindings.map((value) => typeof value === 'boolean' ? Number(value) : value);
        expect(db.prepare(sql).get(...bindings as any[])?.sum).toBe(expected);
        expect(expected).toBe(normalizeToMonthlyCents(90000, effectiveBillingCadence({ cadence_owner: owner, billing_frequency: frequency }, cycle)));
      } finally {
        db.close();
        void conn.destroy();
      }
    });
  });
}
