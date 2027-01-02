import { randomUUID } from 'node:crypto';
import type {
  AlgapayConnectionRow,
  AlgapayEventCursorRow,
  AlgapayInvoiceDelegationRow,
  AlgapayMerchantMappingRow,
} from '@alga-psa/db';
import type { AlgaPayConnectionStore, AlgaPayConnectionTx } from '../../src/services/algapay/connectionStore';
import type { AlgaPaySecretStore } from '../../src/services/algapay/connectionService';

/** In-memory persistence port that records every DB write so tests can assert no secret reaches it. */
export function createMemoryStore(now: () => Date) {
  let rows = new Map<string, AlgapayConnectionRow>();
  let mappings = new Map<string, AlgapayMerchantMappingRow>();
  let delegations = new Map<string, AlgapayInvoiceDelegationRow>();
  let cursors = new Map<string, AlgapayEventCursorRow>();
  const writes: unknown[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  let seq = 0;

  const cursorKey = (tenant: string, connectionId: string) => `${tenant}:${connectionId}`;

  const assertMappingConstraints = (candidate: AlgapayMerchantMappingRow, ignoreId?: string) => {
    for (const m of mappings.values()) {
      if (m.mapping_id === ignoreId) continue;
      if (
        m.tenant === candidate.tenant &&
        m.connection_id === candidate.connection_id &&
        m.merchant_ref === candidate.merchant_ref &&
        m.provider === candidate.provider
      ) {
        throw Object.assign(new Error('duplicate key algapay_merchant_mappings_merchant_ux'), { code: '23505' });
      }
      if (
        candidate.is_default &&
        candidate.status === 'active' &&
        m.tenant === candidate.tenant &&
        m.is_default &&
        m.status === 'active'
      ) {
        throw Object.assign(new Error('duplicate key algapay_merchant_mappings_default_ux'), { code: '23505' });
      }
    }
  };

  const tx: AlgaPayConnectionTx = {
    async findLatest(tenant) {
      const mine = [...rows.values()].filter((r) => r.tenant === tenant);
      mine.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.connection_id.localeCompare(b.connection_id));
      return mine.length ? mine[mine.length - 1] : null;
    },
    async findById(tenant, id) {
      const r = rows.get(id);
      return r && r.tenant === tenant ? r : null;
    },
    async listConnections(tenant) {
      const mine = [...rows.values()].filter((r) => r.tenant === tenant);
      mine.sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.connection_id.localeCompare(a.connection_id));
      return mine;
    },
    async insert(tenant, values) {
      const row: AlgapayConnectionRow = {
        tenant,
        connection_id: randomUUID(),
        terms_ref: null,
        last_sync_at: null,
        revoked_at: null,
        created_at: new Date(now().getTime() + seq++),
        updated_at: now(),
        ...values,
      };
      writes.push(JSON.parse(JSON.stringify(row)));
      rows.set(row.connection_id, row);
      return row;
    },
    async update(tenant, id, patch) {
      const r = rows.get(id);
      if (!r || r.tenant !== tenant) throw new Error('row not found');
      writes.push(JSON.parse(JSON.stringify(patch)));
      const next = { ...r, ...patch, updated_at: now() };
      rows.set(id, next);
      return next;
    },
    async listMappings(tenant, filter) {
      const mine = [...mappings.values()].filter((m) => {
        if (m.tenant !== tenant) return false;
        if (filter?.connectionId && m.connection_id !== filter.connectionId) return false;
        if (filter?.status && m.status !== filter.status) return false;
        return true;
      });
      mine.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.mapping_id.localeCompare(b.mapping_id));
      return mine;
    },
    async findMappingById(tenant, mappingId) {
      const m = mappings.get(mappingId);
      return m && m.tenant === tenant ? m : null;
    },
    async findMappingByMerchant(tenant, connectionId, merchantRef, provider) {
      for (const m of mappings.values()) {
        if (
          m.tenant === tenant &&
          m.connection_id === connectionId &&
          m.merchant_ref === merchantRef &&
          m.provider === provider
        ) {
          return m;
        }
      }
      return null;
    },
    async findDefaultMapping(tenant) {
      for (const m of mappings.values()) {
        if (m.tenant === tenant && m.is_default && m.status === 'active') return m;
      }
      return null;
    },
    async insertMapping(tenant, values) {
      const conn = rows.get(values.connection_id);
      if (!conn || conn.tenant !== tenant) {
        throw Object.assign(new Error('foreign key violation'), { code: '23503' });
      }
      const row: AlgapayMerchantMappingRow = {
        tenant,
        mapping_id: randomUUID(),
        is_default: false,
        writer_generation: 1,
        status: 'active',
        created_at: new Date(now().getTime() + seq++),
        updated_at: now(),
        ...values,
      };
      assertMappingConstraints(row);
      writes.push(JSON.parse(JSON.stringify(row)));
      mappings.set(row.mapping_id, row);
      return row;
    },
    async updateMapping(tenant, connectionId, mappingId, patch) {
      const m = mappings.get(mappingId);
      if (!m || m.tenant !== tenant || m.connection_id !== connectionId) throw new Error('mapping not found');
      const next: AlgapayMerchantMappingRow = { ...m, ...patch, updated_at: now() };
      assertMappingConstraints(next, mappingId);
      writes.push(JSON.parse(JSON.stringify(patch)));
      mappings.set(mappingId, next);
      return next;
    },
    async clearDefaultMappings(tenant, exceptMappingId) {
      for (const [id, m] of mappings.entries()) {
        if (m.tenant === tenant && m.is_default && id !== exceptMappingId) {
          const next = { ...m, is_default: false, updated_at: now() };
          mappings.set(id, next);
        }
      }
    },
    async updateMappingsByConnection(tenant, connectionId, patch) {
      const updated: AlgapayMerchantMappingRow[] = [];
      for (const [id, m] of mappings.entries()) {
        if (m.tenant === tenant && m.connection_id === connectionId) {
          const next = { ...m, ...patch, updated_at: now() };
          assertMappingConstraints(next, id);
          mappings.set(id, next);
          updated.push(next);
        }
      }
      return updated;
    },
    async findDelegationById(tenant, delegationId) {
      const d = delegations.get(delegationId);
      return d && d.tenant === tenant ? d : null;
    },
    async findDelegationByInvoiceId(tenant, invoiceId) {
      for (const d of delegations.values()) {
        if (d.tenant === tenant && d.invoice_id === invoiceId) return d;
      }
      return null;
    },
    async listDelegationsByConnection(tenant, connectionId) {
      const mine = [...delegations.values()].filter(
        (d) => d.tenant === tenant && d.connection_id === connectionId,
      );
      mine.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.delegation_id.localeCompare(b.delegation_id));
      return mine;
    },
    async insertDelegation(tenant, values) {
      const m = mappings.get(values.mapping_id);
      if (!m || m.tenant !== tenant || m.connection_id !== values.connection_id) {
        throw Object.assign(new Error('foreign key violation'), { code: '23503' });
      }
      for (const existing of delegations.values()) {
        if (existing.tenant === tenant && existing.invoice_id === values.invoice_id) {
          throw Object.assign(new Error('duplicate key algapay_invoice_delegations_invoice_ux'), { code: '23505' });
        }
      }
      const row: AlgapayInvoiceDelegationRow = {
        tenant,
        delegation_id: randomUUID(),
        revision: 1,
        state: 'pending',
        remote_request_id: null,
        hosted_url: null,
        authority_expires_at: null,
        writer_generation: 1,
        effective_amount_minor: null,
        pending_amount_minor: null,
        coordination_state: null,
        created_at: new Date(now().getTime() + seq++),
        updated_at: now(),
        ...values,
      };
      writes.push(JSON.parse(JSON.stringify(row)));
      delegations.set(row.delegation_id, row);
      return row;
    },
    async updateDelegationReconciliation(tenant, connectionId, delegationId, patch) {
      const d = delegations.get(delegationId);
      if (!d || d.tenant !== tenant || d.connection_id !== connectionId) throw new Error('delegation not found');
      const previous = d.coordination_state;
      const { repaymentReplacement, externalRefundReplacement, ...rowPatch } = patch;
      if (repaymentReplacement && externalRefundReplacement) return d;
      const validReplacementTarget = Boolean(
        rowPatch.remote_request_id &&
        rowPatch.remote_request_id !== d.remote_request_id &&
        !previous?.repayment_retired_request_ids?.includes(rowPatch.remote_request_id) &&
        rowPatch.revision !== undefined &&
        rowPatch.revision > d.revision,
      );
      const repaymentRotating = Boolean(
        repaymentReplacement &&
        previous?.repayment_hold_adjustment_id === repaymentReplacement.adjustmentId &&
        d.remote_request_id === repaymentReplacement.previousRequestId &&
        validReplacementTarget,
      );
      const externalRefundRotating = Boolean(
        externalRefundReplacement &&
        !previous?.repayment_hold_adjustment_id &&
        d.remote_request_id === externalRefundReplacement.previousRequestId &&
        validReplacementTarget,
      );
      if ((repaymentReplacement && !repaymentRotating) || (externalRefundReplacement && !externalRefundRotating)) {
        return d;
      }
      const rotating = repaymentRotating || externalRefundRotating;
      if (!rotating && rowPatch.remote_request_id && previous?.repayment_retired_request_ids?.includes(rowPatch.remote_request_id)) {
        return d;
      }
      if (rowPatch.revision != null && rowPatch.revision < d.revision) return d;
      const next: AlgapayInvoiceDelegationRow = { ...d, ...rowPatch, updated_at: now() };
      writes.push(JSON.parse(JSON.stringify(patch)));
      delegations.set(delegationId, next);
      return next;
    },
    async findEventCursor(tenant, connectionId) {
      return cursors.get(cursorKey(tenant, connectionId)) ?? null;
    },
    async upsertEventCursor(tenant, connectionId, values) {
      const key = cursorKey(tenant, connectionId);
      const existing = cursors.get(key);
      const timestamp = now();
      const next: AlgapayEventCursorRow = {
        tenant,
        connection_id: connectionId,
        cursor: values.cursor,
        last_sequence: values.last_sequence,
        last_polled_at: values.last_polled_at ?? timestamp,
        created_at: existing?.created_at ?? timestamp,
        updated_at: timestamp,
      };
      writes.push(JSON.parse(JSON.stringify(next)));
      cursors.set(key, next);
      return next;
    },
  };

  const store: AlgaPayConnectionStore = {
    transaction(_tenant, fn) {
      const run = chain.then(async () => {
        const snapRows = new Map(rows);
        const snapMappings = new Map(mappings);
        const snapDelegations = new Map(delegations);
        const snapCursors = new Map(cursors);
        try {
          return await fn(tx);
        } catch (e) {
          rows = snapRows;
          mappings = snapMappings;
          delegations = snapDelegations;
          cursors = snapCursors;
          throw e;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
    latest: tx.findLatest,
    findById: tx.findById,
    listConnections: tx.listConnections,
    listMappings: tx.listMappings,
    findMappingById: tx.findMappingById,
    findMappingByMerchant: tx.findMappingByMerchant,
    findDefaultMapping: tx.findDefaultMapping,
    findDelegationById: tx.findDelegationById,
    findDelegationByInvoiceId: tx.findDelegationByInvoiceId,
    listDelegationsByConnection: tx.listDelegationsByConnection,
    findEventCursor: tx.findEventCursor,
  };
  return {
    store,
    writes,
    rows: () => [...rows.values()],
    mappings: () => [...mappings.values()],
    delegations: () => [...delegations.values()],
    cursors: () => [...cursors.values()],
  };
}

export function createMemorySecrets() {
  const data = new Map<string, string>();
  const key = (t: string, n: string) => `${t}/${n}`;
  const secrets: AlgaPaySecretStore = {
    async get(t, n) {
      return data.get(key(t, n));
    },
    async set(t, n, v) {
      data.set(key(t, n), v);
    },
    async delete(t, n) {
      data.delete(key(t, n));
    },
  };
  return { secrets, data };
}
