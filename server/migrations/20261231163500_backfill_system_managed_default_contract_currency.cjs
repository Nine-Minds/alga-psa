'use strict';

/**
 * One-time idempotent data repair (alga-2026-0003734):
 *
 * Heals two mixed-currency lockup states affecting non-USD tenants:
 *   - Case B: Tenants whose `default_billing_settings.default_currency_code` is
 *     non-USD, where the provisioned MSP system client (`tenant_companies.is_default = true`
 *     with `deleted_at IS NULL`, or `clients.properties->>'is_system_client' = 'true'`)
 *     remained on `'USD'` (and may also own a `'USD'` system-managed default contract).
 *   - Case A: Any non-template `contracts` row with `is_system_managed_default = true`
 *     whose `currency_code` disagrees with its owner client's `default_currency_code`.
 *
 * Every update is gated by the same safety preconditions as runtime currency sync:
 * skip if the client has an active or confirmed scheduled non-default contract in a
 * different currency, or if the system-managed default contract has `contract_lines`,
 * non-voided invoices/charges, or unbilled/non-voided ticket materials. Voided invoices
 * (`cancelled`, `canceled`, `void`, `voided`) do not block.
 *
 * Citus safety:
 *   - Uses the local CJS `tenantDb` shim (never `@alga-psa/db`).
 *   - Every JOIN and UPDATE includes `tenant`.
 *   - Candidate rows are selected first in keyset-paginated batches and updated by
 *     `(tenant, primary_key)` with literal/bound values (no SQL functions/casts in SET).
 */

const { tenantDb } = require('./utils/tenantDb.cjs');

exports.config = { transaction: false };

const BATCH_SIZE = 200;
const VOIDED_INVOICE_STATUSES = new Set(['cancelled', 'canceled', 'void', 'voided']);

function normalizeCurrencyCode(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toUpperCase()
    : 'USD';
}

function isVoidedInvoiceStatus(status) {
  return typeof status === 'string' && VOIDED_INVOICE_STATUSES.has(status.trim().toLowerCase());
}

function normalizeDateOnly(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const year = String(value.getFullYear()).padStart(4, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  return null;
}

function toLocalDateInTimeZone(instant, timeZone) {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(instant);
      const get = (type) => parts.find((part) => part.type === type)?.value;
      const year = get('year');
      const month = get('month');
      const day = get('day');
      if (year && month && day) {
        return `${year}-${month}-${day}`;
      }
    } catch {
      // Invalid timezone: fall back to UTC below.
    }
  }
  return instant.toISOString().slice(0, 10);
}

function deriveActiveAssignmentStatus(startDateValue, endDateValue, nowDate) {
  const startDate = normalizeDateOnly(startDateValue);
  const endDate = normalizeDateOnly(endDateValue);
  if (startDate && startDate > nowDate) {
    return 'scheduled';
  }
  if (endDate && endDate < nowDate) {
    return 'expired';
  }
  return 'active';
}

async function getTenantLocalToday(knex, tenant, now, todayCache, hasTenantSettings) {
  if (todayCache.has(tenant)) {
    return todayCache.get(tenant);
  }
  let timezone = null;
  if (hasTenantSettings) {
    try {
      const row = await tenantDb(knex, tenant)
        .table('tenant_settings')
        .select('settings')
        .first();
      let settings = row?.settings;
      if (typeof settings === 'string') {
        settings = JSON.parse(settings);
      }
      if (settings && typeof settings.timezone === 'string' && settings.timezone.length > 0) {
        timezone = settings.timezone;
      }
    } catch {
      timezone = null;
    }
  }
  const today = toLocalDateInTimeZone(now, timezone);
  todayCache.set(tenant, today);
  return today;
}

async function isSafeToSyncDefaultContractCurrency(
  knex,
  tenant,
  clientId,
  targetCurrencyCode,
  defaultContract,
  now,
  todayCache,
  tables
) {
  const db = tenantDb(knex, tenant);

  if (tables.client_contracts && tables.contracts) {
    const nonDefaultQuery = db.table('client_contracts as cc');
    db.tenantJoin(nonDefaultQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');
    const nonDefaultRows = await nonDefaultQuery
      .where({
        'cc.client_id': clientId,
        'cc.is_active': true,
        'c.is_active': true,
      })
      .andWhere((qb) => {
        qb.whereNull('c.is_system_managed_default').orWhere('c.is_system_managed_default', false);
      })
      .select({
        start_date: 'cc.start_date',
        end_date: 'cc.end_date',
        currency_code: 'c.currency_code',
        contract_status: 'c.status',
      });

    const mismatched = nonDefaultRows.filter(
      (row) => normalizeCurrencyCode(row.currency_code) !== targetCurrencyCode
    );
    if (mismatched.length > 0) {
      const today = await getTenantLocalToday(knex, tenant, now, todayCache, tables.tenant_settings);
      const hasConflict = mismatched.some((row) => {
        const status = deriveActiveAssignmentStatus(row.start_date, row.end_date, today);
        return status === 'active' || (status === 'scheduled' && row.contract_status !== 'draft');
      });
      if (hasConflict) {
        return false;
      }
    }
  }

  if (!defaultContract) {
    return true;
  }

  if (tables.contract_lines) {
    const lineRow = await db.table('contract_lines')
      .where({ contract_id: defaultContract.contract_id })
      .select('contract_line_id')
      .first();
    if (lineRow) {
      return false;
    }
  }

  let clientContractIds = [];
  if (tables.client_contracts) {
    const assignments = await db.table('client_contracts')
      .where({ contract_id: defaultContract.contract_id })
      .select('client_contract_id');
    clientContractIds = assignments
      .map((row) => row.client_contract_id)
      .filter((id) => typeof id === 'string' && id.length > 0);
  }

  if (clientContractIds.length > 0 && tables.invoices) {
    const directInvoices = await db.table('invoices')
      .whereIn('client_contract_id', clientContractIds)
      .select('status');
    if (directInvoices.some((invoice) => !isVoidedInvoiceStatus(invoice.status))) {
      return false;
    }
  }

  if (clientContractIds.length > 0 && tables.invoice_charges) {
    const chargeQuery = db.table('invoice_charges as ic');
    if (tables.invoices) {
      db.tenantJoin(chargeQuery, 'invoices as i', 'ic.invoice_id', 'i.invoice_id', { type: 'left' });
      const chargeRows = await chargeQuery
        .whereIn('ic.client_contract_id', clientContractIds)
        .select({
          invoice_id: 'ic.invoice_id',
          joined_invoice_id: 'i.invoice_id',
          invoice_status: 'i.status',
        });
      if (
        chargeRows.some(
          (row) => !row.invoice_id || !row.joined_invoice_id || !isVoidedInvoiceStatus(row.invoice_status)
        )
      ) {
        return false;
      }
    } else {
      const chargeRow = await chargeQuery
        .whereIn('ic.client_contract_id', clientContractIds)
        .select('ic.item_id')
        .first();
      if (chargeRow) {
        return false;
      }
    }
  }

  if (tables.ticket_materials) {
    const materialQuery = db.table('ticket_materials as tm');
    if (tables.invoices) {
      db.tenantJoin(materialQuery, 'invoices as i', 'tm.billed_invoice_id', 'i.invoice_id', { type: 'left' });
      const materialRows = await materialQuery
        .where('tm.contract_id', defaultContract.contract_id)
        .select({
          is_billed: 'tm.is_billed',
          billed_invoice_id: 'tm.billed_invoice_id',
          joined_invoice_id: 'i.invoice_id',
          invoice_status: 'i.status',
        });
      if (
        materialRows.some(
          (row) =>
            row.is_billed !== true ||
            !row.billed_invoice_id ||
            !row.joined_invoice_id ||
            !isVoidedInvoiceStatus(row.invoice_status)
        )
      ) {
        return false;
      }
    } else {
      const materialRow = await materialQuery
        .where('tm.contract_id', defaultContract.contract_id)
        .select('tm.ticket_material_id')
        .first();
      if (materialRow) {
        return false;
      }
    }
  }

  return true;
}

async function backfillSystemManagedDefaultContractCurrency(knex, at = new Date()) {
  const tableNames = [
    'clients',
    'contracts',
    'client_contracts',
    'contract_lines',
    'default_billing_settings',
    'tenant_companies',
    'invoices',
    'invoice_charges',
    'ticket_materials',
    'tenant_settings',
  ];
  const tables = {};
  for (const name of tableNames) {
    const res = await knex.raw('SELECT to_regclass(?) IS NOT NULL AS present', [name]);
    tables[name] = Boolean(res?.rows?.[0]?.present);
  }

  const summary = {
    updatedClientsCaseB: 0,
    updatedContractsCaseB: 0,
    skippedCaseB: 0,
    updatedContractsCaseA: 0,
    skippedCaseA: 0,
  };

  if (!tables.clients || !tables.contracts) {
    return summary;
  }

  const timestamp = at.toISOString();
  const todayCache = new Map();

  // Case B: MSP system client still on 'USD' while tenant default currency is non-'USD'.
  if (tables.default_billing_settings) {
    let lastTenant = null;
    while (true) {
      const settingsQuery = knex('default_billing_settings')
        .select('tenant', 'default_currency_code')
        .whereNotNull('default_currency_code')
        .orderBy('tenant', 'asc')
        .limit(BATCH_SIZE);
      if (lastTenant !== null) {
        settingsQuery.andWhere('tenant', '>', lastTenant);
      }

      const settingsBatch = await settingsQuery;
      if (settingsBatch.length === 0) {
        break;
      }
      lastTenant = settingsBatch[settingsBatch.length - 1].tenant;

      for (const settingsRow of settingsBatch) {
        const tenant = settingsRow.tenant;
        const targetCurrency = normalizeCurrencyCode(settingsRow.default_currency_code);
        if (targetCurrency === 'USD') {
          continue;
        }

        const db = tenantDb(knex, tenant);
        const systemClientIds = new Set();

        if (tables.tenant_companies) {
          const defaultCompanyRows = await db.table('tenant_companies')
            .where({ is_default: true })
            .whereNull('deleted_at')
            .select('client_id');
          for (const row of defaultCompanyRows) {
            if (row.client_id) {
              systemClientIds.add(row.client_id);
            }
          }
        }

        const propertySystemClients = await db.table('clients')
          .whereRaw("properties->>'is_system_client' = ?", ['true'])
          .select('client_id');
        for (const row of propertySystemClients) {
          if (row.client_id) {
            systemClientIds.add(row.client_id);
          }
        }

        if (systemClientIds.size === 0) {
          continue;
        }

        const candidateClients = await db.table('clients')
          .whereIn('client_id', [...systemClientIds])
          .select('client_id', 'default_currency_code');

        for (const client of candidateClients) {
          if (normalizeCurrencyCode(client.default_currency_code) !== 'USD') {
            continue;
          }

          const contractRows = await db.table('contracts')
            .where({
              owner_client_id: client.client_id,
              is_system_managed_default: true,
            })
            .select('contract_id', 'currency_code', 'is_template');
          const defaultContract = contractRows.find((row) => row.is_template !== true) || null;

          const safe = await isSafeToSyncDefaultContractCurrency(
            knex,
            tenant,
            client.client_id,
            targetCurrency,
            defaultContract,
            at,
            todayCache,
            tables
          );

          if (!safe) {
            summary.skippedCaseB += 1;
            continue;
          }

          await db.table('clients')
            .where({ client_id: client.client_id })
            .update({
              default_currency_code: targetCurrency,
              updated_at: timestamp,
            });
          summary.updatedClientsCaseB += 1;

          if (defaultContract && normalizeCurrencyCode(defaultContract.currency_code) !== targetCurrency) {
            await db.table('contracts')
              .where({ contract_id: defaultContract.contract_id })
              .update({
                currency_code: targetCurrency,
                updated_at: timestamp,
              });
            summary.updatedContractsCaseB += 1;
          }
        }
      }
    }
  }

  // Case A: Non-template system-managed default contract whose currency_code disagrees
  // with its owner client's default_currency_code.
  let lastCursorTenant = null;
  let lastCursorContractId = null;
  while (true) {
    const result = lastCursorTenant !== null && lastCursorContractId !== null
      ? await knex.raw(
          `
            SELECT c.tenant,
                   c.contract_id,
                   c.owner_client_id,
                   c.currency_code AS contract_currency_code,
                   cl.default_currency_code AS client_currency_code
            FROM contracts AS c
            JOIN clients AS cl
              ON cl.tenant = c.tenant
             AND cl.client_id = c.owner_client_id
            WHERE c.is_system_managed_default = true
              AND COALESCE(c.is_template, false) = false
              AND c.owner_client_id IS NOT NULL
              AND UPPER(TRIM(COALESCE(c.currency_code, 'USD'))) <> UPPER(TRIM(COALESCE(cl.default_currency_code, 'USD')))
              AND (c.tenant > ? OR (c.tenant = ? AND c.contract_id > ?))
            ORDER BY c.tenant ASC, c.contract_id ASC
            LIMIT ?
          `,
          [lastCursorTenant, lastCursorTenant, lastCursorContractId, BATCH_SIZE]
        )
      : await knex.raw(
          `
            SELECT c.tenant,
                   c.contract_id,
                   c.owner_client_id,
                   c.currency_code AS contract_currency_code,
                   cl.default_currency_code AS client_currency_code
            FROM contracts AS c
            JOIN clients AS cl
              ON cl.tenant = c.tenant
             AND cl.client_id = c.owner_client_id
            WHERE c.is_system_managed_default = true
              AND COALESCE(c.is_template, false) = false
              AND c.owner_client_id IS NOT NULL
              AND UPPER(TRIM(COALESCE(c.currency_code, 'USD'))) <> UPPER(TRIM(COALESCE(cl.default_currency_code, 'USD')))
            ORDER BY c.tenant ASC, c.contract_id ASC
            LIMIT ?
          `,
          [BATCH_SIZE]
        );

    const rows = result.rows || [];
    if (rows.length === 0) {
      break;
    }

    const lastRow = rows[rows.length - 1];
    lastCursorTenant = lastRow.tenant;
    lastCursorContractId = lastRow.contract_id;

    for (const row of rows) {
      const targetCurrency = normalizeCurrencyCode(row.client_currency_code);
      const safe = await isSafeToSyncDefaultContractCurrency(
        knex,
        row.tenant,
        row.owner_client_id,
        targetCurrency,
        {
          contract_id: row.contract_id,
          currency_code: row.contract_currency_code,
        },
        at,
        todayCache,
        tables
      );

      if (!safe) {
        summary.skippedCaseA += 1;
        continue;
      }

      await tenantDb(knex, row.tenant)
        .table('contracts')
        .where({ contract_id: row.contract_id })
        .update({
          currency_code: targetCurrency,
          updated_at: timestamp,
        });
      summary.updatedContractsCaseA += 1;
    }
  }

  return summary;
}

exports.backfillSystemManagedDefaultContractCurrency = backfillSystemManagedDefaultContractCurrency;

exports.up = async function up(knex) {
  const summary = await backfillSystemManagedDefaultContractCurrency(knex);
  console.log('[backfill_system_managed_default_contract_currency]', summary);
};

// Safe no-op: repairing broken mixed-currency mismatches cannot losslessly restore prior invalid state.
exports.down = async function down() {};
