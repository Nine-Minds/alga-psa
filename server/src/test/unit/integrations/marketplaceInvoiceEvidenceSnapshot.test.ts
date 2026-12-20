import { describe, expect, it } from 'vitest';
import {
  CLIENT_SAFE_SNAPSHOT_HEADER_KEYS,
  CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS,
  computeProrationFactorPure,
  computeSegmentCostAndMarginPure,
  minorUnitsToDecimal6Pure,
  projectClientSafeInvoiceEvidenceSnapshotPure,
  projectInternalInvoiceEvidenceSnapshotPure,
  type MarketplaceInvoiceEvidenceSnapshotRow,
  type MarketplaceInvoiceEvidenceSnapshotSegmentRow,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

function makeHeaderRow(
  overrides: Partial<MarketplaceInvoiceEvidenceSnapshotRow> = {}
): MarketplaceInvoiceEvidenceSnapshotRow {
  return {
    tenant: '00000000-0000-4000-8000-000000000001',
    snapshot_id: '00000000-0000-4000-8000-000000000010',
    invoice_id: '00000000-0000-4000-8000-000000000020',
    client_id: '00000000-0000-4000-8000-000000000030',
    invoice_number: 'INV-2026-0042',
    invoice_status: 'sent',
    snapshot_status: 'finalized',
    currency_code: 'USD',
    currency_fraction_digits: 2,
    billing_period_start: '2026-01-01',
    billing_period_end: '2026-02-01',
    subtotal_minor_units: '104839',
    tax_minor_units: '0',
    total_amount_minor_units: '104839',
    version_token: 'sha256:token-123',
    source_version: 'sha256:source-123',
    policy_version: 'sha256:policy-123',
    draft_state_version: 'sha256:draft-123',
    contract_revision_version: 'sha256:rev-123',
    binding_ids: ['00000000-0000-4000-8000-000000000040'],
    segment_count: 2,
    captured_at: '2026-02-01T00:00:00.000Z',
    captured_by: 'user-1',
    finalized_at: '2026-02-01T00:05:00.000Z',
    finalized_by: 'user-1',
    created_at: '2026-02-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:05:00.000Z',
    ...overrides,
  };
}

function makeSegmentRow(
  overrides: Partial<MarketplaceInvoiceEvidenceSnapshotSegmentRow> = {}
): MarketplaceInvoiceEvidenceSnapshotSegmentRow {
  return {
    tenant: '00000000-0000-4000-8000-000000000001',
    segment_id: '00000000-0000-4000-8000-000000000100',
    snapshot_id: '00000000-0000-4000-8000-000000000010',
    invoice_id: '00000000-0000-4000-8000-000000000020',
    segment_ordinal: 0,
    segment_kind: 'recurring',
    segment_start: '2026-01-01',
    segment_end: '2026-02-01',
    quantity: '10.000000',
    prior_quantity: null,
    quantity_delta: null,
    service_id: '00000000-0000-4000-8000-000000000200',
    product_name: 'Microsoft 365 Business Premium',
    product_sku: 'M365-BP-001',
    unit_of_measure: 'seat',
    line_description: 'Microsoft 365 Business Premium (10 seats)',
    client_id: '00000000-0000-4000-8000-000000000030',
    client_contract_id: '00000000-0000-4000-8000-000000000300',
    contract_line_id: '00000000-0000-4000-8000-000000000400',
    config_id: '00000000-0000-4000-8000-000000000500',
    binding_id: '00000000-0000-4000-8000-000000000040',
    quantity_authority: 'assigned',
    measure: 'assigned_seats',
    invoice_charge_item_id: '00000000-0000-4000-8000-000000000600',
    invoice_charge_detail_id: '00000000-0000-4000-8000-000000000700',
    settled_adjustment_id: null,
    sell_currency_code: 'USD',
    sell_unit_rate_minor_units: '10000',
    sell_unit_rate_decimal: '100.000000',
    sell_net_amount_minor_units: '100000',
    sell_tax_amount_minor_units: '0',
    pricing_mode: 'target_margin',
    precedence_source: 'contract_item_override',
    policy_id: '00000000-0000-4000-8000-000000000800',
    policy_version_id: '00000000-0000-4000-8000-000000000801',
    policy_version_number: 1,
    rate_decimal: '0.200000',
    repricing_timing: 'next_service_period_boundary',
    pricing_decision_id: '00000000-0000-4000-8000-000000000802',
    pricing_publication_id: '00000000-0000-4000-8000-000000000803',
    revision_id: '00000000-0000-4000-8000-000000000900',
    revision_version: 1,
    segment_key: null,
    subject_mapping_id: '00000000-0000-4000-8000-000000000910',
    observation_ids: ['obs-wholesale-secret-1'],
    share_ids: ['share-internal-1'],
    evidence_refs: ['distributor:ingram:inv-999'],
    supplier_offer_id: '00000000-0000-4000-8000-000000000920',
    cost_entry_id: '00000000-0000-4000-8000-000000000930',
    cost_source_kind: 'provider_api',
    cost_finality: 'final',
    cost_currency_code: 'USD',
    cost_unit_rate: '80.000000',
    cost_total_amount: '800.000000',
    cost_effective_start: '2026-01-01T00:00:00.000Z',
    cost_observed_at: '2026-01-01T01:00:00.000Z',
    margin_amount_minor_units: '20000',
    margin_rate_decimal: '0.200000',
    margin_status: 'computed',
    is_prorated: false,
    covered_days: 31,
    period_days: 31,
    proration_factor: '1.000000',
    proration_basis: 'full_period',
    created_at: '2026-02-01T00:00:00.000Z',
    ...overrides,
  };
}

function collectAllKeys(obj: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(obj)) {
    for (const item of obj) collectAllKeys(item, out);
  } else if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      out.add(key);
      collectAllKeys(val, out);
    }
  }
  return out;
}

describe('Marketplace invoice evidence snapshot — lossless BigInt math (S12 F026)', () => {
  it('converts minor units accurately across 2-decimal, 0-decimal, and 3-decimal ISO currencies', () => {
    expect(minorUnitsToDecimal6Pure(10000, 'USD')).toEqual({
      decimal6: '100.000000',
      fractionDigits: 2,
    });
    expect(minorUnitsToDecimal6Pure(500, 'JPY')).toEqual({
      decimal6: '500.000000',
      fractionDigits: 0,
    });
    expect(minorUnitsToDecimal6Pure(1250, 'KWD')).toEqual({
      decimal6: '1.250000',
      fractionDigits: 3,
    });
  });

  it('computes exact gross margin for 20% markup, 20% target margin, and fixed-rate recurring charges', () => {
    // 20% markup: $80 cost -> $96 sell, 10 seats
    const markup = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '10',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 9600,
      sellNetAmountMinorUnits: 96000,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
      coveredDays: 31,
      periodDays: 31,
    });
    expect(markup.sellUnitRateDecimal).toBe('96.000000');
    expect(markup.costTotalAmount).toBe('800.000000');
    expect(markup.marginAmountMinorUnits).toBe(16000);
    expect(markup.marginRateDecimal).toBe('0.166667');
    expect(markup.marginStatus).toBe('computed');
    expect(markup.isProrated).toBe(false);
    expect(markup.prorationFactor).toBe('1.000000');

    // 20% target margin: $80 cost -> $100 sell, 10 seats
    const margin = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '10',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 100000,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
      coveredDays: 31,
      periodDays: 31,
    });
    expect(margin.costTotalAmount).toBe('800.000000');
    expect(margin.marginAmountMinorUnits).toBe(20000);
    expect(margin.marginRateDecimal).toBe('0.200000');
    expect(margin.marginStatus).toBe('computed');

    // Fixed rate: $80 cost -> $115 fixed sell, 5 seats
    const fixed = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '5',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 11500,
      sellNetAmountMinorUnits: 57500,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
    });
    expect(fixed.costTotalAmount).toBe('400.000000');
    expect(fixed.marginAmountMinorUnits).toBe(17500);
    expect(fixed.marginRateDecimal).toBe('0.304348');
    expect(fixed.marginStatus).toBe('computed');
  });

  it('computes exact prorated cost & margin for positive and negative mid-period contract_change deltas', () => {
    // +1 seat for 15 of 31 days at $80 cost / $100 sell (sell net = 4839 cents)
    const add = computeSegmentCostAndMarginPure({
      segmentKind: 'contract_change',
      quantity: '11',
      quantityDelta: '1',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 4839,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
      coveredDays: 15,
      periodDays: 31,
    });
    expect(add.isProrated).toBe(true);
    expect(add.prorationFactor).toBe('0.483871');
    expect(add.costTotalAmount).toBe('38.709677');
    // 4839 - 3871 = 968 minor units
    expect(add.marginAmountMinorUnits).toBe(968);
    expect(add.marginRateDecimal).toBe('0.200041');
    expect(add.marginStatus).toBe('computed');

    // -1 seat credit for 15 of 31 days (sell net = -4839 cents)
    const remove = computeSegmentCostAndMarginPure({
      segmentKind: 'contract_change',
      quantity: '9',
      quantityDelta: '-1',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: -4839,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
      coveredDays: 15,
      periodDays: 31,
    });
    expect(remove.costTotalAmount).toBe('-38.709677');
    expect(remove.marginAmountMinorUnits).toBe(-968);
    expect(remove.marginRateDecimal).toBe('0.200041');
    expect(remove.marginStatus).toBe('computed');
  });

  it('reports missing_cost, not_applicable, and currency_mismatch without inferring exchange rates', () => {
    const missing = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '10',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 100000,
      costCurrencyCode: null,
      costUnitRate: null,
    });
    expect(missing.marginStatus).toBe('missing_cost');
    expect(missing.costTotalAmount).toBeNull();
    expect(missing.marginAmountMinorUnits).toBeNull();
    expect(missing.marginRateDecimal).toBeNull();

    // EUR cost vs USD sell: costTotalAmount is preserved in EUR, margin is NEVER FX-inferred
    const mismatch = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '10',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 100000,
      costCurrencyCode: 'EUR',
      costUnitRate: '80.000000',
    });
    expect(mismatch.marginStatus).toBe('currency_mismatch');
    expect(mismatch.costCurrencyCode).toBe('EUR');
    expect(mismatch.costTotalAmount).toBe('800.000000');
    expect(mismatch.marginAmountMinorUnits).toBeNull();
    expect(mismatch.marginRateDecimal).toBeNull();

    // Zero qty & zero sell -> not_applicable
    const zero = computeSegmentCostAndMarginPure({
      segmentKind: 'recurring',
      quantity: '0',
      sellCurrencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 0,
      costCurrencyCode: 'USD',
      costUnitRate: '80.000000',
    });
    expect(zero.marginStatus).toBe('not_applicable');
    expect(zero.marginRateDecimal).toBeNull();

    expect(computeProrationFactorPure(12, 30)).toEqual({
      isProrated: true,
      coveredDays: 12,
      periodDays: 30,
      prorationFactor: '0.400000',
    });
  });
});

describe('Marketplace invoice evidence snapshot — internal & strict client-safe projectors (S12 F027)', () => {
  it('projects full internal provenance in deterministic segment_ordinal order', () => {
    const header = makeHeaderRow();
    const seg1 = makeSegmentRow({
      segment_id: '00000000-0000-4000-8000-000000000101',
      segment_ordinal: 1,
      segment_kind: 'contract_change',
      segment_start: '2026-01-17',
      segment_end: '2026-02-01',
      quantity: '11.000000',
      prior_quantity: '10.000000',
      quantity_delta: '1.000000',
      sell_net_amount_minor_units: '4839',
      cost_total_amount: '38.709677',
      margin_amount_minor_units: '968',
      margin_rate_decimal: '0.200041',
      is_prorated: true,
      covered_days: 15,
      period_days: 31,
      proration_factor: '0.483871',
      proration_basis: 'daily_calendar',
    });
    const seg0 = makeSegmentRow({ segment_ordinal: 0 });

    // Intentionally pass out of order to verify deterministic sort by segment_ordinal
    const internal = projectInternalInvoiceEvidenceSnapshotPure(header, [seg1, seg0]);
    expect(internal.snapshotId).toBe(header.snapshot_id);
    expect(internal.snapshotStatus).toBe('finalized');
    expect(internal.versionStamp).toEqual({
      versionToken: 'sha256:token-123',
      sourceVersion: 'sha256:source-123',
      policyVersion: 'sha256:policy-123',
      draftStateVersion: 'sha256:draft-123',
      contractRevisionVersion: 'sha256:rev-123',
    });
    expect(internal.segments.map((s) => s.segmentOrdinal)).toEqual([0, 1]);
    expect(internal.segments[0].costUnitRate).toBe('80.000000');
    expect(internal.segments[0].marginAmountMinorUnits).toBe(20000);
    expect(internal.segments[0].policyVersionId).toBe('00000000-0000-4000-8000-000000000801');
    expect(internal.segments[0].observationIds).toEqual(['obs-wholesale-secret-1']);
    expect(internal.segments[1].segmentKind).toBe('contract_change');
    expect(internal.segments[1].quantityDelta).toBe('1.000000');
  });

  it('constructs client-safe projection via strict allowlist with zero wholesale, policy, or internal keys', () => {
    const header = makeHeaderRow();
    const seg0 = makeSegmentRow({ segment_ordinal: 0 });
    const seg1 = makeSegmentRow({
      segment_ordinal: 1,
      segment_kind: 'contract_change',
      segment_start: '2026-01-17',
      segment_end: '2026-02-01',
      quantity: '11.000000',
      prior_quantity: '10.000000',
      quantity_delta: '1.000000',
      line_description: 'Microsoft 365 Business Premium (+1 seat proration)',
      sell_net_amount_minor_units: '4839',
      is_prorated: true,
      covered_days: 15,
      period_days: 31,
    });

    const clientSafe = projectClientSafeInvoiceEvidenceSnapshotPure(header, [seg1, seg0]);

    // Strict exact-key allowlist check on header and every segment
    expect(Object.keys(clientSafe).sort()).toEqual([...CLIENT_SAFE_SNAPSHOT_HEADER_KEYS].sort());
    expect(clientSafe.segments).toHaveLength(2);
    for (const seg of clientSafe.segments) {
      expect(Object.keys(seg).sort()).toEqual([...CLIENT_SAFE_SNAPSHOT_SEGMENT_KEYS].sort());
    }

    // Verify customer-safe values are preserved in order
    expect(clientSafe.invoiceId).toBe(header.invoice_id);
    expect(clientSafe.invoiceNumber).toBe('INV-2026-0042');
    expect(clientSafe.currencyCode).toBe('USD');
    expect(clientSafe.billingPeriodStart).toBe('2026-01-01');
    expect(clientSafe.billingPeriodEnd).toBe('2026-02-01');
    expect(clientSafe.finalizedAt).toBe('2026-02-01T00:05:00.000Z');
    expect(clientSafe.segments[0]).toEqual({
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP-001',
      unitOfMeasure: 'seat',
      lineDescription: 'Microsoft 365 Business Premium (10 seats)',
      segmentStart: '2026-01-01',
      segmentEnd: '2026-02-01',
      quantity: '10.000000',
      isProrated: false,
      coveredDays: 31,
      periodDays: 31,
      segmentKind: 'recurring',
      sellUnitRateMinorUnits: 10000,
      sellNetAmountMinorUnits: 100000,
      currencyCode: 'USD',
    });
    expect(clientSafe.segments[1].segmentKind).toBe('contract_change');
    expect(clientSafe.segments[1].isProrated).toBe(true);
    expect(clientSafe.segments[1].coveredDays).toBe(15);

    // Exhaustive denylist assertion across all keys AND serialized JSON payload
    const allKeys = Array.from(collectAllKeys(clientSafe));
    const forbiddenKeyPattern =
      /cost|margin|markup|supplier|offer|vendor|distributor|policy|decision|publication|binding|observation|share|evidence|version|snapshot|tenant|clientId|rateDecimal|residual|authority|^measure$|revision|adjustment/i;
    for (const key of allKeys) {
      expect(key, `forbidden key "${key}" leaked into client-safe projection`).not.toMatch(
        forbiddenKeyPattern
      );
    }

    const serialized = JSON.stringify(clientSafe);
    for (const secretNeedle of [
      '80.000000',
      '800.000000',
      '20000',
      '0.200000',
      'provider_api',
      'target_margin',
      'contract_item_override',
      'sha256:token-123',
      'sha256:source-123',
      'obs-wholesale-secret-1',
      'share-internal-1',
      'distributor:ingram',
      header.snapshot_id,
      header.client_id,
      seg0.supplier_offer_id!,
      seg0.cost_entry_id!,
      seg0.policy_id!,
      seg0.binding_id,
    ]) {
      expect(serialized).not.toContain(secretNeedle);
    }
  });
});

describe('Community Edition inert stubs for invoice evidence snapshots (S12)', () => {
  it('refuses EE writes/math with edition_unavailable and returns null/inert on reads/draft-delete', async () => {
    expect(() => ceStubMarketplace.minorUnitsToDecimal6Pure(10000, 'USD')).toThrowError(
      ceStubMarketplace.MarketplaceInvoiceEvidenceSnapshotError
    );
    expect(() =>
      ceStubMarketplace.computeSegmentCostAndMarginPure({
        segmentKind: 'recurring',
        quantity: '1',
        sellCurrencyCode: 'USD',
        sellUnitRateMinorUnits: 1000,
        sellNetAmountMinorUnits: 1000,
      })
    ).toThrowError(ceStubMarketplace.MarketplaceInvoiceEvidenceSnapshotError);
    expect(() =>
      ceStubMarketplace.projectClientSafeInvoiceEvidenceSnapshotPure(makeHeaderRow(), [])
    ).toThrowError(ceStubMarketplace.MarketplaceInvoiceEvidenceSnapshotError);

    await expect(
      ceStubMarketplace.captureDraftInvoiceEvidenceSnapshot({} as never, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.finalizeInvoiceEvidenceSnapshot({} as never, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    await expect(
      ceStubMarketplace.unfinalizeInvoiceEvidenceSnapshot({} as never, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    expect(
      await ceStubMarketplace.deleteDraftInvoiceEvidenceSnapshot({} as never, 'tenant-1', 'inv-1')
    ).toEqual({ deleted: false });

    expect(
      await ceStubMarketplace.readInternalInvoiceEvidenceSnapshot({} as never, 'tenant-1', {
        invoiceId: 'inv-1',
        user: { user_id: 'u-1', user_type: 'internal' },
      })
    ).toBeNull();

    expect(
      await ceStubMarketplace.readClientSafeInvoiceEvidenceSnapshot({} as never, 'tenant-1', {
        invoiceId: 'inv-1',
        user: { user_id: 'u-2', user_type: 'client' },
      })
    ).toBeNull();
  });
});
