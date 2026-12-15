import { seedDeferredRevenueFixtures } from './deferredRevenueReport.fixtures';
import { describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createWorkspaceTestDbConnection } from '../../../../../db/test-utils/workspaceConnection';
import { v4 as uuidv4 } from 'uuid';

import { buildDeferredRevenueReport } from './compose';
import type { ClientRollforward, CurrencySection } from './types';

/**
 * Required workspace database coverage. Each case seeds a scratch tenant in a
 * transaction and rolls it back. The runner migrates the disposable database.
 */

const TENANT = uuidv4();



function clientByName(section: CurrencySection, name: string): ClientRollforward {
  const client = section.clients.find((row) => row.clientName === name);
  if (!client) throw new Error(`client ${name} not in section`);
  return client;
}

describe('deferred revenue report — database-backed integration', () => {
  it('rolls credits and hours forward across two months with the tie-out and carry invariants', async () => {
    const db = createWorkspaceTestDbConnection();

    try {
      const trx = await db.transaction();
      try {
        const { clientAId } = await seedDeferredRevenueFixtures(trx, TENANT);

        // ── February rollforward ────────────────────────────────────────
        const feb = await buildDeferredRevenueReport(trx, TENANT, '2026-02');
        const usdFeb = feb.sections.find((section) => section.currencyCode === 'USD');
        expect(usdFeb).toBeDefined();

        const acme = clientByName(usdFeb!, 'Acme Corp');
        // Credits: opening 5000 + 800, applied -2000, expired -800 → 3000.
        expect(acme.credits.opening).toBe(5800);
        expect(acme.credits.applied).toBe(-2000);
        expect(acme.credits.expired).toBe(-800);
        expect(acme.credits.closing).toBe(3000);
        // Prepayment credit detail is flagged QBO-unreachable.
        expect(acme.creditDetails).toHaveLength(2);
        const prepayDetail = acme.creditDetails.find((detail) => detail.sourceKind === 'prepayment');
        expect(prepayDetail).toBeDefined();
        expect(prepayDetail!.qboReachable).toBe(false);
        expect(prepayDetail!.remainingAmount).toBe(3000);
        // Hours: monthly bucket (Feb 1–28) issued its fee, burned a partial
        // allowance, forfeited the rest at period end.
        expect(acme.hours.issued).toBe(100000);
        expect(acme.hours.applied).toBeCloseTo(-(2000 * (100000 / 6000)), 6);
        expect(acme.hours.closing).toBe(0);

        const globex = clientByName(usdFeb!, 'Globex');
        // Rollover bucket period 1 (Jan 15–Feb 14): opened at full allowance,
        // burn attributed to Feb (its end month), carry handed to period 2
        // (started Feb 15) so period 1 closes at zero. Period 2 (Feb 15–Mar
        // 14) issued its fee and stays active, its closing holding the carry.
        const rate = 60000 / 3000;
        expect(globex.hours.opening).toBe(3000 * rate);
        expect(globex.hours.issued).toBe(60000);
        expect(globex.hours.applied).toBe(-(2400 * rate));
        expect(globex.hours.expired).toBe(0);
        expect(globex.hours.closing).toBe((3000 + 600) * rate);
        expect(globex.bucketDetails).toHaveLength(2);

        // Tie-out invariant: closing credits ≡ derived available credit, as
        // availableCreditByClientQuery (packages/billing/src/lib/creditBalance.ts)
        // defines it — non-expired tracking rows whose expiration has not passed.
        const available = await trx('credit_tracking')
          .where({ tenant: TENANT, client_id: clientAId, is_expired: false })
          .where((qb) => {
            qb.whereNull('expiration_date').orWhere('expiration_date', '>', new Date().toISOString());
          })
          .sum({ total: 'remaining_amount' })
          .first();
        expect(Number(available?.total ?? 0)).toBe(acme.credits.closing);

        // ── March rollforward: closing(Feb) = opening(Mar) ─────────────
        const mar = await buildDeferredRevenueReport(trx, TENANT, '2026-03');
        const usdMar = mar.sections.find((section) => section.currencyCode === 'USD');
        expect(usdMar).toBeDefined();

        const acmeMar = clientByName(usdMar!, 'Acme Corp');
        expect(acmeMar.credits.opening).toBe(acme.credits.closing);
        expect(acmeMar.credits.closing).toBe(3000);
        expect(acmeMar.hours.opening).toBe(0);

        const globexMar = clientByName(usdMar!, 'Globex');
        expect(globexMar.hours.opening).toBe(globex.hours.closing);
        expect(globexMar.hours.issued).toBe(0);
        expect(globexMar.hours.applied).toBe(-(900 * rate));
        // Leftover 2700: 600 rolled-in minutes lapse, 2100 carry to April.
        expect(globexMar.hours.expired).toBe(-(600 * rate));
        expect(globexMar.hours.closing).toBe(2100 * rate);

        // The fallback note is disclosed because the rollover bucket spans
        // month boundaries.
        expect(feb.notes.length).toBeGreaterThan(0);
      } finally {
        // Never persist the scratch tenant: roll back unconditionally.
        await trx.rollback().catch(() => undefined);
      }
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });

  it('reconstructs month-M detail for a credit issued in M-1 and fully applied in M+1 (fix round 3)', async () => {
    const db = createWorkspaceTestDbConnection();

    try {
      const trx = await db.transaction();
      try {
        const clientId = uuidv4();
        const now = new Date().toISOString();
        await trx('tenants').insert({
          tenant: TENANT,
          client_name: 'Deferred Revenue Integration',
          email: 'deferred-revenue@example.test',
          created_at: now,
          updated_at: now,
        });
        await trx('clients').insert({
          tenant: TENANT,
          client_id: clientId,
          client_name: 'Acme Corp',
          client_type: 'company',
          is_tax_exempt: false,
          billing_cycle: 'monthly',
          default_currency_code: 'USD',
          lifecycle_status: 'active',
          created_at: now,
          updated_at: now,
        });

        const insertCreditTxn = async (over: {
          amount: number;
          type: string;
          created_at: string;
          description?: string;
          related_transaction_id?: string;
          metadata?: Record<string, unknown>;
        }) => {
          const [inserted] = await trx('transactions')
            .insert({
              tenant: TENANT,
              client_id: clientId,
              amount: over.amount,
              type: over.type,
              created_at: over.created_at,
              status: 'completed',
              description: over.description ?? over.type,
              currency_code: 'USD',
              invoice_id: null,
              related_transaction_id: over.related_transaction_id ?? null,
              metadata: over.metadata ?? null,
            })
            .returning('transaction_id');
          return inserted.transaction_id;
        };

        // Credit issued in M-1 (Jan), fully applied in M+1 (Mar). The current
        // tracking row says remaining 0 — the February report must still show
        // the full outstanding liability and reconcile detail to closing.
        const issuanceId = await insertCreditTxn({
          amount: 2000,
          type: 'credit_issuance',
          created_at: '2026-01-15T10:00:00.000Z',
          description: 'M-1 prepayment credit',
        });
        const creditId = uuidv4();
        await trx('credit_tracking').insert({
          tenant: TENANT,
          credit_id: creditId,
          transaction_id: issuanceId,
          client_id: clientId,
          amount: 2000,
          remaining_amount: 0,
          created_at: '2026-01-15T10:00:00.000Z',
          is_expired: false,
          updated_at: now,
          currency_code: 'USD',
        });
        await insertCreditTxn({
          amount: -2000,
          type: 'credit_application',
          created_at: '2026-03-10T10:00:00.000Z',
          description: 'M+1 full application',
          related_transaction_id: issuanceId,
          metadata: {
            applied_credits: [{ creditId, amount: 2000, transactionId: issuanceId }],
          },
        });

        const feb = await buildDeferredRevenueReport(trx, TENANT, '2026-02');
        const usdFeb = feb.sections.find((section) => section.currencyCode === 'USD');
        expect(usdFeb).toBeDefined();
        const acmeFeb = clientByName(usdFeb!, 'Acme Corp');
        expect(acmeFeb.credits.opening).toBe(2000);
        expect(acmeFeb.credits.closing).toBe(2000);
        expect(acmeFeb.creditDetails).toHaveLength(1);
        expect(acmeFeb.creditDetails[0].creditId).toBe(creditId);
        expect(acmeFeb.creditDetails[0].remainingAmount).toBe(2000);
        expect(
          acmeFeb.creditDetails.reduce((sum, detail) => sum + detail.remainingAmount, 0),
        ).toBe(acmeFeb.credits.closing);

        const mar = await buildDeferredRevenueReport(trx, TENANT, '2026-03');
        const usdMar = mar.sections.find((section) => section.currencyCode === 'USD');
        const acmeMar = clientByName(usdMar!, 'Acme Corp');
        expect(acmeMar.credits.closing).toBe(0);
        expect(acmeMar.creditDetails).toHaveLength(1);
        expect(acmeMar.creditDetails[0].remainingAmount).toBe(0);
        expect(
          acmeMar.creditDetails.reduce((sum, detail) => sum + detail.remainingAmount, 0),
        ).toBe(acmeMar.credits.closing);
      } finally {
        await trx.rollback().catch(() => undefined);
      }
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });

  it('restores a credit reversed by a FinancialService-shaped credit_adjustment with only related_transaction_id (fix round 3)', async () => {
    const db = createWorkspaceTestDbConnection();

    try {
      const trx = await db.transaction();
      try {
        const clientId = uuidv4();
        const now = new Date().toISOString();
        await trx('tenants').insert({
          tenant: TENANT,
          client_name: 'Deferred Revenue Integration',
          email: 'deferred-revenue@example.test',
          created_at: now,
          updated_at: now,
        });
        await trx('clients').insert({
          tenant: TENANT,
          client_id: clientId,
          client_name: 'Acme Corp',
          client_type: 'company',
          is_tax_exempt: false,
          billing_cycle: 'monthly',
          default_currency_code: 'USD',
          lifecycle_status: 'active',
          created_at: now,
          updated_at: now,
        });

        const insertCreditTxn = async (over: {
          amount: number;
          type: string;
          created_at: string;
          description?: string;
          related_transaction_id?: string;
          metadata?: Record<string, unknown>;
        }) => {
          const [inserted] = await trx('transactions')
            .insert({
              tenant: TENANT,
              client_id: clientId,
              amount: over.amount,
              type: over.type,
              created_at: over.created_at,
              status: 'completed',
              description: over.description ?? over.type,
              currency_code: 'USD',
              invoice_id: null,
              related_transaction_id: over.related_transaction_id ?? null,
              metadata: over.metadata ?? null,
            })
            .returning('transaction_id');
          return inserted.transaction_id;
        };

        // Credit issued in Jan, fully applied in Feb (canonical
        // metadata.applied_credits), then reversed in Mar the way
        // FinancialService.bulkTransactionOperation (reverse) writes it: a
        // credit_adjustment with only related_transaction_id → the original
        // application, and no metadata. Tracking is left at the stale 0 the
        // legacy writer leaves — the reconstruction must restore 2000 from the
        // ledger for the reversal month without trusting tracking.
        const issuanceId = await insertCreditTxn({
          amount: 2000,
          type: 'credit_issuance',
          created_at: '2026-01-15T10:00:00.000Z',
          description: 'Credit reversed via FinancialService',
        });
        const creditId = uuidv4();
        await trx('credit_tracking').insert({
          tenant: TENANT,
          credit_id: creditId,
          transaction_id: issuanceId,
          client_id: clientId,
          amount: 2000,
          remaining_amount: 0,
          created_at: '2026-01-15T10:00:00.000Z',
          is_expired: false,
          updated_at: now,
          currency_code: 'USD',
        });
        const applicationId = await insertCreditTxn({
          amount: -2000,
          type: 'credit_application',
          created_at: '2026-02-10T10:00:00.000Z',
          description: 'Full application',
          related_transaction_id: issuanceId,
          metadata: {
            applied_credits: [{ creditId, amount: 2000, transactionId: issuanceId }],
          },
        });
        await insertCreditTxn({
          amount: 2000,
          type: 'credit_adjustment',
          created_at: '2026-03-10T10:00:00.000Z',
          description: 'FinancialService reversal',
          related_transaction_id: applicationId,
        });

        const mar = await buildDeferredRevenueReport(trx, TENANT, '2026-03');
        const usdMar = mar.sections.find((section) => section.currencyCode === 'USD');
        expect(usdMar).toBeDefined();
        const acmeMar = clientByName(usdMar!, 'Acme Corp');
        expect(acmeMar.credits.closing).toBe(2000);
        expect(acmeMar.creditDetails).toHaveLength(1);
        expect(acmeMar.creditDetails[0].creditId).toBe(creditId);
        expect(acmeMar.creditDetails[0].remainingAmount).toBe(2000);
        expect(
          acmeMar.creditDetails.reduce((sum, detail) => sum + detail.remainingAmount, 0),
        ).toBe(acmeMar.credits.closing);
      } finally {
        await trx.rollback().catch(() => undefined);
      }
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
