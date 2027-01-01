import { describe, expect, it, vi } from 'vitest';
import {
  classifyImport, importMetadata, matchCustomers, ownershipOf, rowFingerprint,
  type AlgaState, type ImportInputRow, type MatchCandidate, type RowPlan, type RowTarget, type StripeCustomerSnapshot, type StripePaymentMethodSnapshot,
} from '../../../lib/payments/stripeImportClassifier';
import { parseImportCsv, resolveImportTarget } from '../../../lib/payments/stripeImportRows';
import { redactAlgaState, redactCustomer } from '../../../lib/payments/stripeImportRedaction';
import { offSessionEvidence } from '../../../lib/payments/stripeImportSnapshot';
import { shouldParkPaymentMethod } from '../../../lib/payments/autopayPolicy';

const T = 'tenant-1';
const ACCOUNT = 'acct_tenant';
const NOW = new Date('2026-10-20T00:00:00Z');

const pm = (id: string, extra: Partial<StripePaymentMethodSnapshot> = {}): StripePaymentMethodSnapshot => ({
  id, type: 'card', created: 100, metadata: {}, offSessionEvidence: true,
  card: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, fingerprint: `fp_${id}` }, ...extra,
});
const customer = (id: string, extra: Partial<StripeCustomerSnapshot> = {}): StripeCustomerSnapshot => ({
  id, email: 'ap@acme.test', name: 'Acme', currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [pm('pm_1')], ...extra,
});
const client = (clientId: string, clientName: string, currency: string | null = 'usd', isInactive = false) =>
  ({ clientId, clientName, currency, isInactive });
const alga = (extra: Partial<AlgaState> = {}): AlgaState => {
  const profiles = extra.profiles ?? [
    { clientId: 'c1', billingProfileId: 'p1', clientName: 'Acme', profileName: 'Default', isActive: true, currency: 'usd' },
    { clientId: 'c2', billingProfileId: 'p2', clientName: 'Globex', profileName: 'Default', isActive: true, currency: 'eur' },
    { clientId: 'c3', billingProfileId: 'p3', clientName: 'Initech', profileName: 'Default', isActive: true, currency: 'usd' },
  ];
  return {
    tenantId: T, accountId: ACCOUNT, now: NOW, supportedCurrencies: ['USD', 'EUR', 'GBP'], enrolledProfileIds: [], mappings: [], paymentMethods: [],
    clients: profiles.map((p) => client(p.clientId, p.clientName, p.currency)),
    newClientCurrency: 'usd', pendingImports: [], permissions: { createClient: true, createProfile: true },
    ...extra, profiles,
  };
};
/** A row's verdict without what redaction deliberately removes. */
const verdict = (plan: RowPlan) => rowFingerprint({ ...plan, methods: plan.methods.map(({ bank: _bank, fingerprint: _fp, ...m }) => ({ ...m, fingerprint: null })) });
const chosen = (rowId: string, customerId: string, target: RowTarget) => ({ rowId, customerId, target });
const row = (rowId: string, clientId: string, billingProfileId: string, customerId: string) =>
  chosen(rowId, customerId, { kind: 'profile', clientId, billingProfileId });

describe('classifyImport', () => {
  it('adopts unclaimed legacy customers only in the verified bound account and stamps that account', () => {
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1')], alga: alga() });
    expect(plan.rows[0]).toMatchObject({ action: 'adopt', needsCustomerStamp: true });
    expect(ownershipOf({}, T, ACCOUNT, 'c1', 'p1')).toBe('unclaimed');
    expect(ownershipOf({ tenant_id: T, stripe_account_id: 'acct_other' }, T, ACCOUNT, 'c1', 'p1')).toBe('claimed-by-other');
    expect(ownershipOf({ tenant_id: T, stripe_account_id: '' }, T, ACCOUNT, 'c1', 'p1')).toBe('claimed-by-other');
    expect(importMetadata(T, 'c1', 'p1', ACCOUNT)).toMatchObject({ stripe_account_id: ACCOUNT });
  });

  it('rejects customer ownership stamped for a different Stripe account', () => {
    const cust = customer('cus_1', { metadata: { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: 'acct_other' } });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() });
    expect(plan.rows[0]).toMatchObject({ action: 'blocked', reason: 'customer-metadata-owned-by-other' });
  });

  it.each([
    ['a partial same-account stamp', { tenant_id: T, stripe_account_id: ACCOUNT }],
    ['a stamp from before accounts were recorded', { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1' }],
  ])('completes %s before mapping it', (_name, metadata) => {
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1', { metadata })], alga: alga() });
    expect(plan.rows[0]).toMatchObject({ action: 'adopt', needsCustomerStamp: true, needsMapping: true });
  });

  const bankMethod = (id: string): StripePaymentMethodSnapshot => ({
    id, type: 'us_bank_account', created: 50, metadata: {}, offSessionEvidence: false,
    bank: { customerId: 'cus_1', last4: '6789', name: 'Bank', accountType: 'checking', fingerprint: null,
      evidence: { verification: 'verified', reason: null, setupIntentId: 'seti_1',
        authorization: { mandateId: 'mandate_1', acceptedAt: 1700000000, acceptanceType: 'online' } } },
  });

  it.each(['tenant_id', 'client_id', 'billing_profile_id', 'stripe_account_id'].flatMap((field) => [
    [field, 'card'], [field, 'us_bank_account'],
  ] as const))(
    'excludes a method with conflicting %s even when it is the active local default (%s), alike in browser and server',
    (field, type) => {
      const claimed = { ...(type === 'card' ? pm('pm_1') : bankMethod('pm_1')), metadata: { [field]: 'other' } };
      const customers = [customer('cus_1', { paymentMethods: [claimed, pm('pm_unclaimed')] })];
      const state = alga({ paymentMethods: [{
        paymentMethodId: 'local', externalPaymentMethodId: 'pm_1', clientId: 'c1', billingProfileId: 'p1', isDefault: true, isDeleted: false,
        status: 'active', ...(type === 'card' ? {} : { type: 'bank_account' as const, mandateId: 'mandate_1' }),
      }] });
      const rows = [row('r', 'c1', 'p1', 'cus_1')];
      const [server] = classifyImport({ rows, customers, alga: state }).rows;

      expect(server).toMatchObject({ action: 'adopt', enrollable: false, enrollmentExternalPaymentMethodId: null });
      expect(server.methods.find((m) => m.externalPaymentMethodId === 'pm_1'))
        .toMatchObject({ action: 'conflict', reason: 'method-claimed-elsewhere', needsMetadataStamp: false, setAsDefault: false });
      expect(server.methods.find((m) => m.externalPaymentMethodId === 'pm_unclaimed')).toMatchObject({ action: 'import' });

      const [browser] = classifyImport({ rows, customers: customers.map(redactCustomer), alga: redactAlgaState(state) }).rows;
      expect(verdict(browser)).toBe(verdict(server));
    },
  );

  it('adopts a customer with cards and no subscriptions, stamping and defaulting', () => {
    const { rows } = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1')], alga: alga() });
    expect(rows[0]).toMatchObject({ action: 'adopt', needsCustomerStamp: true, needsMapping: true, enrollable: true, enrollmentExternalPaymentMethodId: 'pm_1' });
    expect(rows[0].methods[0]).toMatchObject({ action: 'import', setAsDefault: true, expMonth: '12', expYear: '2030', scaRisk: false });
  });

  it('prefers the Stripe invoice default, otherwise the newest card, and never displaces an existing default', () => {
    const cust = customer('cus_1', { defaultPaymentMethodId: 'pm_old', paymentMethods: [pm('pm_new', { created: 300 }), pm('pm_old', { created: 100 })] });
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() }).rows[0].methods.find((c) => c.setAsDefault)?.externalPaymentMethodId).toBe('pm_old');
    const noPref = { ...cust, defaultPaymentMethodId: null };
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [noPref], alga: alga() }).rows[0].methods.find((c) => c.setAsDefault)?.externalPaymentMethodId).toBe('pm_new');
    const withDefault = alga({ paymentMethods: [{ paymentMethodId: 'x', externalPaymentMethodId: 'pm_existing', clientId: 'c1', billingProfileId: 'p1', isDefault: true, isDeleted: false, status: 'active' }] });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: withDefault }).rows[0];
    expect(plan.methods.some((c) => c.setAsDefault)).toBe(false);
    // A default the customer no longer holds is kept but not offered for enrollment.
    expect(plan.enrollmentExternalPaymentMethodId).toBeNull();
    const attached = { ...cust, paymentMethods: [...cust.paymentMethods, pm('pm_existing')] };
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [attached], alga: withDefault }).rows[0].enrollmentExternalPaymentMethodId)
      .toBe('pm_existing');
  });

  it('classifies a fully imported row as already-imported on re-run', () => {
    const stamped = { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: ACCOUNT, source: 'alga_import' };
    const cust = customer('cus_1', { metadata: stamped, paymentMethods: [pm('pm_1', { metadata: stamped })] });
    const state = alga({
      mappings: [{ clientId: 'c1', billingProfileId: 'p1', customerId: 'cus_1' }],
      paymentMethods: [{ paymentMethodId: 'x', externalPaymentMethodId: 'pm_1', clientId: 'c1', billingProfileId: 'p1', isDefault: true, isDeleted: false, status: 'active' }],
    });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: state }).rows[0];
    expect(plan.action).toBe('already-imported');
    expect(plan.methods[0].action).toBe('already-imported');
    expect(plan.needsCustomerStamp || plan.needsMapping).toBe(false);
  });

  it('adopts a failed import whose customer and card are already stamped but not locally persisted', () => {
    const stamped = { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: ACCOUNT, source: 'alga_import' };
    const customerWithStampedCard = customer('cus_1', {
      metadata: stamped,
      paymentMethods: [pm('pm_1', { metadata: stamped })],
    });

    const plan = classifyImport({
      rows: [row('r', 'c1', 'p1', 'cus_1')],
      customers: [customerWithStampedCard],
      alga: alga(),
    }).rows[0];

    expect(plan).toMatchObject({ action: 'adopt', needsCustomerStamp: false, needsMapping: true });
    expect(plan.methods[0]).toMatchObject({ action: 'import', needsMetadataStamp: false });
  });

  it('does not re-activate a card parked in requires_update', () => {
    const stamped = { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: ACCOUNT };
    const state = alga({
      mappings: [{ clientId: 'c1', billingProfileId: 'p1', customerId: 'cus_1' }],
      paymentMethods: [{ paymentMethodId: 'x', externalPaymentMethodId: 'pm_1', clientId: 'c1', billingProfileId: 'p1', isDefault: true, isDeleted: false, status: 'requires_update' }],
    });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1', { metadata: stamped, paymentMethods: [pm('pm_1', { metadata: stamped })] })], alga: state }).rows[0];
    expect(plan.methods[0].action).toBe('already-imported');
    expect(plan.action).toBe('already-imported');
    expect(plan.enrollable).toBe(false); // a parked card is not a chargeable enrollment target
  });

  it('conflicts when the cus_ is already claimed by another client/profile', () => {
    const state = alga({ mappings: [{ clientId: 'c2', billingProfileId: 'p2', customerId: 'cus_1' }] });
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1')], alga: state }).rows[0])
      .toMatchObject({ action: 'blocked', reason: 'customer-claimed-by-other' });
  });

  it('conflicts when Stripe metadata already names another client', () => {
    const cust = customer('cus_1', { metadata: { tenant_id: T, client_id: 'c2', billing_profile_id: 'p2' } });
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() }).rows[0])
      .toMatchObject({ action: 'blocked', reason: 'customer-metadata-owned-by-other' });
  });

  it('conflicts when the profile is already mapped to a different customer (never orphans it)', () => {
    const state = alga({ mappings: [{ clientId: 'c1', billingProfileId: 'p1', customerId: 'cus_other' }] });
    expect(classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1')], alga: state }).rows[0].reason).toBe('profile-mapped-to-other-customer');
  });

  it('conflicts on every row when the same cus_ appears twice in the input', () => {
    const { rows } = classifyImport({ rows: [row('a', 'c1', 'p1', 'cus_1'), row('b', 'c2', 'p2', 'cus_1')], customers: [customer('cus_1')], alga: alga() });
    expect(rows.map((r) => [r.action, r.reason])).toEqual([['blocked', 'duplicate-customer-in-input'], ['blocked', 'duplicate-customer-in-input']]);
  });

  it('conflicts when one profile is given two different customers', () => {
    const { rows } = classifyImport({ rows: [row('a', 'c1', 'p1', 'cus_1'), row('b', 'c1', 'p1', 'cus_2')], customers: [customer('cus_1'), customer('cus_2')], alga: alga() });
    expect(rows.every((r) => r.reason === 'duplicate-profile-in-input')).toBe(true);
  });

  it('skips non-card payment methods visibly with unsupported-method, never dropping them', () => {
    const cust = customer('cus_1', { paymentMethods: [pm('pm_1'), { id: 'pm_bank', type: 'us_bank_account', created: 1, metadata: {}, offSessionEvidence: false }] });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() }).rows[0];
    expect(plan.methods).toHaveLength(2);
    expect(plan.methods.find((c) => c.externalPaymentMethodId === 'pm_bank')).toMatchObject({ action: 'skip', reason: 'bank-verification-unproven' });
  });

  it('skips expired cards visibly', () => {
    const cust = customer('cus_1', { paymentMethods: [pm('pm_1', { card: { brand: 'visa', last4: '1111', expMonth: 9, expYear: 2026, fingerprint: null } })] });
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() }).rows[0];
    expect(plan.methods[0]).toMatchObject({ action: 'skip', reason: 'expired-card' });
    expect(plan.enrollable).toBe(false);
    expect(plan.warnings).toContain('no-importable-method');
  });

  it('flags SCA risk on imported cards without off-session evidence but still imports them', () => {
    const cust = customer('cus_1', { paymentMethods: [pm('pm_1', { offSessionEvidence: false })] });
    const card = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [cust], alga: alga() }).rows[0].methods[0];
    expect(card).toMatchObject({ action: 'import', scaRisk: true });
  });

  it('respects non-USD billing currency and never assumes USD', () => {
    const eur = classifyImport({ rows: [row('r', 'c2', 'p2', 'cus_1')], customers: [customer('cus_1', { currency: 'eur' })], alga: alga() }).rows[0];
    expect(eur).toMatchObject({ action: 'adopt', currency: 'eur' });
    expect(eur.warnings).not.toContain('customer-currency-mismatch');
    const mismatch = classifyImport({ rows: [row('r', 'c2', 'p2', 'cus_1')], customers: [customer('cus_1', { currency: 'usd' })], alga: alga() }).rows[0];
    expect(mismatch.warnings).toContain('customer-currency-mismatch');
    const unsupported = alga({ profiles: [{ clientId: 'c2', billingProfileId: 'p2', clientName: 'G', profileName: 'D', isActive: true, currency: 'xof' }] });
    expect(classifyImport({ rows: [row('r', 'c2', 'p2', 'cus_1')], customers: [customer('cus_1')], alga: unsupported }).rows[0].reason).toBe('currency-unsupported');
    const none = alga({ profiles: [{ clientId: 'c2', billingProfileId: 'p2', clientName: 'G', profileName: 'D', isActive: true, currency: null }] });
    expect(classifyImport({ rows: [row('r', 'c2', 'p2', 'cus_1')], customers: [customer('cus_1')], alga: none }).rows[0].reason).toBe('currency-not-configured');
  });

  it('skips unknown, deleted, malformed customers and unknown profiles', () => {
    const { rows } = classifyImport({
      rows: [row('a', 'c1', 'p1', 'cus_missing'), row('b', 'c2', 'p2', 'cus_del'), row('c', 'c3', 'p3', 'nope'), row('d', 'cX', 'pX', 'cus_1')],
      customers: [customer('cus_del', { deleted: true })], alga: alga(),
    });
    expect(rows.map((r) => r.reason)).toEqual(['customer-not-found', 'customer-deleted', 'invalid-customer-id', 'profile-not-found']);
  });

  it('adopts a customer with no cards (mapping only)', () => {
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1', { paymentMethods: [] })], alga: alga() }).rows[0];
    expect(plan).toMatchObject({ action: 'adopt', enrollable: false });
    expect(plan.warnings).toContain('no-payment-methods');
  });

  it('does not offer enrollment when already enrolled', () => {
    const plan = classifyImport({ rows: [row('r', 'c1', 'p1', 'cus_1')], customers: [customer('cus_1')], alga: alga({ enrolledProfileIds: ['p1'] }) }).rows[0];
    expect(plan).toMatchObject({ alreadyEnrolled: true, enrollable: false });
  });
});

describe('matchCustomers', () => {
  const candidate = (clientId: string, billingProfileId: string, clientName: string, extra: Partial<MatchCandidate> = {}): MatchCandidate =>
    ({ clientId, billingProfileId, clientName, profileName: 'Default', email: null, mapped: false, clientActiveProfileCount: 1, ...extra });
  const candidates = [
    candidate('c1', 'p1', 'Acme Corp', { email: 'AP@acme.test' }),
    candidate('c2', 'p2', 'Globex Inc.'),
    candidate('c3', 'p3', 'Multi', { profileName: 'A', email: 'm@multi.test', clientActiveProfileCount: 2 }),
    candidate('c4', 'p4', 'Shared One', { email: 'ap@shared.test' }),
    candidate('c5', 'p5', 'Shared Two', { email: 'ap@shared.test' }),
    candidate('c6', 'p6', 'Taken', { mapped: true }),
    candidate('c7', 'p7', 'Linked'),
    candidate('c8', 'p8', 'Dormant', { clientInactive: true }),
  ];
  const match = (customers: StripeCustomerSnapshot[], extra: Partial<Parameters<typeof matchCustomers>[0]> = {}) =>
    matchCustomers({ tenantId: T, accountId: ACCOUNT, customers, candidates, mappings: [], ...extra });
  const bare = (id: string, name: string | null, email: string | null = null, extra: Partial<StripeCustomerSnapshot> = {}) =>
    customer(id, { name, email, paymentMethods: [], ...extra });

  it('gives every customer exactly one outcome with the right reason', () => {
    const listed = [
      bare('cus_linked', 'Linked'), bare('cus_email', 'Other', 'ap@ACME.test'), bare('cus_name', 'globex inc'),
      bare('cus_profiles', 'x', 'm@multi.test'), bare('cus_clients', 'x', 'ap@shared.test'), bare('cus_taken', 'Taken'),
      bare('cus_none', 'Nobody Ltd', 'no@one.test'), bare('cus_dormant', 'Dormant'),
    ];
    const outcomes = match(listed, { mappings: [{ clientId: 'c7', billingProfileId: 'p7', customerId: 'cus_linked' }] });
    expect(Object.keys(outcomes).sort()).toEqual(listed.map((c) => c.id).sort());
    expect(outcomes.cus_linked).toEqual({ kind: 'linked', clientId: 'c7', billingProfileId: 'p7' });
    expect(outcomes.cus_email).toEqual({ kind: 'match', matchedBy: 'email', clientId: 'c1', billingProfileId: 'p1' });
    expect(outcomes.cus_name).toEqual({ kind: 'match', matchedBy: 'name', clientId: 'c2', billingProfileId: 'p2' });
    expect(outcomes.cus_profiles).toMatchObject({ kind: 'candidates', reason: 'multiple-profiles' });
    expect(outcomes.cus_clients).toMatchObject({ kind: 'candidates', reason: 'multiple-clients',
      candidates: [{ clientId: 'c4' }, { clientId: 'c5' }] });
    // A client whose only profile is taken is recognised, not reported as unknown.
    expect(outcomes.cus_taken).toMatchObject({ kind: 'candidates', reason: 'profile-taken', candidates: [{ clientId: 'c6', billingProfileId: 'p6' }] });
    expect(outcomes.cus_none).toEqual({ kind: 'none' });
    expect(outcomes.cus_dormant).toMatchObject({ kind: 'candidates', reason: 'client-inactive' });
  });

  it('treats several customers matching one profile as ambiguous for all of them', () => {
    const outcomes = match([bare('cus_a', 'x', 'ap@acme.test'), bare('cus_b', 'Acme Corp'), bare('cus_c', 'Acme Corp')]);
    expect(Object.values(outcomes).map((o) => o.kind === 'candidates' && o.reason)).toEqual(Array(3).fill('multiple-customers'));
  });

  it('prefers Stripe metadata and an unfinished import over email and name', () => {
    const stamped = bare('cus_stamped', 'Acme Corp', 'ap@acme.test', { metadata: { tenant_id: T, client_id: 'c2', billing_profile_id: 'p2' } });
    const renamed = bare('cus_renamed', 'Edited away', 'edited@x.test');
    const outcomes = match([stamped, renamed, bare('cus_byname', 'Globex Inc')],
      { pendingImports: [{ customerId: 'cus_renamed', clientId: 'c1', billingProfileId: 'p1' }] });
    expect(outcomes.cus_stamped).toEqual({ kind: 'match', matchedBy: 'metadata', clientId: 'c2', billingProfileId: 'p2' });
    expect(outcomes.cus_renamed).toEqual({ kind: 'match', matchedBy: 'earlier-import', clientId: 'c1', billingProfileId: 'p1' });
    // The weaker claim on the same profile gives way.
    expect(outcomes.cus_byname).toMatchObject({ kind: 'candidates', reason: 'multiple-customers' });
  });

  it('ignores a metadata match stamped for another account or tenant', () => {
    const claim = { client_id: 'c2', billing_profile_id: 'p2' };
    const outcomes = match([
      bare('cus_account', 'Nobody', null, { metadata: { ...claim, tenant_id: T, stripe_account_id: 'acct_other' } }),
      bare('cus_tenant', 'Nobody Else', null, { metadata: { ...claim, tenant_id: 'other', stripe_account_id: ACCOUNT } }),
    ]);
    expect(outcomes).toEqual({ cus_account: { kind: 'none' }, cus_tenant: { kind: 'none' } });
  });
});

describe('set rules', () => {
  const customers = ['cus_a', 'cus_b', 'cus_c'].map((id) => customer(id, { paymentMethods: [] }));
  const run = (rows: ImportInputRow[], state = alga()) => classifyImport({ rows, customers, alga: state }).rows;
  const fresh = (name: string, profileName = '', billingEmail = 'ap@new.test'): RowTarget => ({ kind: 'new-client', name, billingEmail, profileName });
  const skip: RowTarget = { kind: 'skip' };

  it('flags the same profile chosen twice, names the other row, and clears when one is not imported', () => {
    const both = run([row('a', 'c1', 'p1', 'cus_a'), row('b', 'c1', 'p1', 'cus_b')]);
    expect(both.map((r) => [r.reason, r.conflictsWith])).toEqual([['duplicate-profile-in-input', ['b']], ['duplicate-profile-in-input', ['a']]]);
    const one = run([row('a', 'c1', 'p1', 'cus_a'), chosen('b', 'cus_b', skip)]);
    expect(one.map((r) => r.action)).toEqual(['adopt', 'not-importing']);
  });

  it('flags the same customer chosen twice and clears when one is not imported', () => {
    expect(run([row('a', 'c1', 'p1', 'cus_a'), row('b', 'c2', 'p2', 'cus_a')]).map((r) => r.reason))
      .toEqual(Array(2).fill('duplicate-customer-in-input'));
    expect(run([row('a', 'c1', 'p1', 'cus_a'), chosen('b', 'cus_a', skip)])[0].action).toBe('adopt');
  });

  it('flags the same new profile name twice and a name the client already uses', () => {
    const site = (rowId: string, profileName: string) => chosen(rowId, `cus_${rowId}`, { kind: 'new-profile', clientId: 'c1', profileName });
    expect(run([site('a', 'North'), site('b', ' north ')]).map((r) => r.reason)).toEqual(Array(2).fill('duplicate-profile-name-in-input'));
    expect(run([site('a', 'North'), chosen('b', 'cus_b', skip)])[0].action).toBe('adopt');
    expect(run([site('a', 'default')])[0]).toMatchObject({ action: 'blocked', reason: 'profile-name-taken' });
    expect(run([site('a', '  ')])[0]).toMatchObject({ action: 'needs-choice', reason: 'profile-name-required' });
  });

  it('shares one new client: the first takes the default profile, the others must name one', () => {
    const rows = run([chosen('a', 'cus_a', fresh('New Co')), chosen('b', 'cus_b', fresh('new co', '', 'other@x.test'))]);
    expect(rows[0]).toMatchObject({ action: 'adopt', newClient: { primary: true }, sharedWith: ['b'] });
    expect(rows[1]).toMatchObject({ action: 'needs-choice', reason: 'profile-name-required',
      newClient: { primary: false, name: 'New Co', billingEmail: 'ap@new.test' } });
    expect(rows[1].clientId).toBe(rows[0].clientId);
    const named = run([chosen('a', 'cus_a', fresh('New Co')), chosen('b', 'cus_b', fresh('New Co', 'West'))]);
    expect(named.map((r) => r.action)).toEqual(['adopt', 'adopt']);
    expect(run([chosen('a', 'cus_a', fresh('New Co')), chosen('b', 'cus_b', fresh('New Co', 'New Co'))])[1].reason).toBe('profile-name-taken');
  });

  it('hands the default profile to the next row when the first is not imported or cannot be', () => {
    const second = chosen('b', 'cus_b', fresh('New Co', 'West'));
    expect(run([chosen('a', 'cus_a', skip), second])[0 + 1]).toMatchObject({ action: 'adopt', newClient: { primary: true } });
    expect(run([{ ...chosen('a', 'cus_a', fresh('New Co')), pending: true }, second])[1].newClient?.primary).toBe(true);
  });

  it('refuses an existing client name, an inactive one, a bad email and missing permission', () => {
    expect(run([chosen('a', 'cus_a', fresh('ACME'))])[0]).toMatchObject({ reason: 'client-name-taken', existingClientId: 'c1' });
    const dormant = alga({ clients: [client('c9', 'Dormant', 'usd', true)] });
    expect(run([chosen('a', 'cus_a', fresh('Dormant'))], dormant)[0].reason).toBe('client-name-inactive');
    expect(run([chosen('a', 'cus_a', fresh('New Co', '', 'nope'))])[0].reason).toBe('invalid-billing-email');
    const none = alga({ permissions: { createClient: false, createProfile: false } });
    expect(run([chosen('a', 'cus_a', fresh('New Co'))], none)[0].reason).toBe('permission-create-client');
    expect(run([chosen('a', 'cus_a', { kind: 'new-profile', clientId: 'c1', profileName: 'West' })], none)[0].reason).toBe('permission-create-profile');
  });
});

describe('rows sharing a new client, as screened and as sent', () => {
  const fresh = (billingEmail: string, profileName = ''): RowTarget => ({ kind: 'new-client', name: 'Acme Two', billingEmail, profileName });
  const state = alga();
  const a = (billingEmail = 'a@new.test') => chosen('a', 'cus_a', fresh(billingEmail));
  const b = chosen('b', 'cus_b', fresh('b@new.test', 'Site B'));
  const stripe = (aExtra: Partial<StripeCustomerSnapshot> = {}) => [customer('cus_a', aExtra), customer('cus_b')];

  /** The screen judges every row but sends only those that can import; each must keep its fingerprint. */
  function screened(rows: ImportInputRow[], customers: StripeCustomerSnapshot[], alga_ = state) {
    const all = classifyImport({ rows, customers, alga: alga_ }).rows;
    const sendable = (i: number) => !rows[i].pending && (all[i].action === 'adopt' || all[i].action === 'already-imported');
    const sent = classifyImport({ rows: rows.filter((_, i) => sendable(i)), customers, alga: alga_ }).rows;
    expect(sent.map(rowFingerprint)).toEqual(all.filter((_, i) => sendable(i)).map(rowFingerprint));
    return { all, sent: sent.map((r) => r.rowId) };
  }

  it('keeps a normal pair together', () => {
    const { all, sent } = screened([a(), b], stripe());
    expect(sent).toEqual(['a', 'b']);
    expect(all.map((r) => r.newClient?.primary)).toEqual([true, false]);
  });

  it.each([
    ['metadata naming another client', stripe({ metadata: { client_id: 'someone-else' } }), state, a(), 'customer-metadata-owned-by-other'],
    ['a deleted customer', stripe({ deleted: true }), state, a(), 'customer-deleted'],
    ['a customer Stripe does not have', [customer('cus_b')], state, a(), 'customer-not-found'],
    ['a customer linked elsewhere', stripe(), alga({ mappings: [{ clientId: 'c1', billingProfileId: 'p1', customerId: 'cus_a' }] }), a(), 'customer-claimed-by-other'],
    ['a deleted customer and a bad email', stripe({ deleted: true }), state, a('nope'), 'customer-deleted'],
  ])('gives the next row the default profile when the first has %s', (_name, customers, alga_, first, reason) => {
    const { all, sent } = screened([first, b], customers, alga_);
    expect(sent).toEqual(['b']);
    expect(all[0]).toMatchObject({ action: 'blocked', reason });
    expect(all[1]).toMatchObject({ action: 'adopt', profileName: 'Acme Two', newClient: { primary: true, billingEmail: 'b@new.test' } });
  });

  it('keeps the first row primary while its email is invalid, and holds the rows sharing its client', () => {
    const { all, sent } = screened([a('nope'), b], stripe());
    expect(sent).toEqual([]);
    expect(all[0]).toMatchObject({ action: 'blocked', reason: 'invalid-billing-email', newClient: { primary: true } });
    expect(all[1]).toMatchObject({ action: 'blocked', reason: 'shared-client-email-invalid', conflictsWith: ['a'], newClient: { primary: false } });
  });

  it.each([
    ['skipped', chosen('a', 'cus_a', { kind: 'skip' })],
    ['still being read', { ...a(), pending: true }],
  ])('gives the next row the default profile when the first is %s', (_name, first) => {
    const { all, sent } = screened([first, b], stripe());
    expect(sent).toEqual(['b']);
    expect(all[1].newClient).toMatchObject({ primary: true, billingEmail: 'b@new.test' });
  });
});

describe('locale independence', () => {
  it('gives the same verdict and fingerprint where the locale collates differently', () => {
    // Lithuanian sorts y next to i: before j, and expYear before expMonth.
    const input = {
      rows: [row('r', 'c1', 'p1', 'cus_1')],
      customers: [customer('cus_1', { paymentMethods: [pm('pm_y'), pm('pm_j')] })],
      alga: alga(),
    };
    const verdict = () => {
      const plan = classifyImport(input).rows[0];
      return [plan.enrollmentExternalPaymentMethodId, rowFingerprint(plan)];
    };
    const expected = verdict();
    expect(expected[0]).toBe('pm_j');
    const lithuanian = new Intl.Collator('lt');
    const spy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, that: string) {
      return lithuanian.compare(String(this), that);
    });
    try {
      expect(verdict()).toEqual(expected);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('browser and server verdicts', () => {
  const mandate = 'mandate_secret';
  const bankMethod: StripePaymentMethodSnapshot = {
    id: 'pm_ach', type: 'us_bank_account', created: 50, metadata: { note: 'private' }, offSessionEvidence: false,
    bank: { customerId: 'cus_1', last4: '6789', name: 'Bank', accountType: 'checking', fingerprint: 'fp_secret',
      evidence: { verification: 'verified', reason: null, setupIntentId: 'seti_secret',
        authorization: { mandateId: mandate, acceptedAt: 1700000000, acceptanceType: 'online' } } },
  };
  const customers = [customer('cus_1', { paymentMethods: [bankMethod] })];
  const state = (storedMandate: string) => alga({
    mappings: [{ clientId: 'c1', billingProfileId: 'p1', customerId: 'cus_1' }],
    paymentMethods: [{ paymentMethodId: 'x', externalPaymentMethodId: 'pm_ach', clientId: 'c1', billingProfileId: 'p1',
      isDefault: true, isDeleted: false, status: 'active', type: 'bank_account', mandateId: storedMandate }],
  });

  it.each([mandate, 'mandate_older'])('agree on redacted data, which carries no mandate or setup ids or fingerprints (%s)', (stored) => {
    const rows = [row('r', 'c1', 'p1', 'cus_1')];
    const server = classifyImport({ rows, customers, alga: state(stored) }).rows[0];
    const redacted = { customers: customers.map(redactCustomer), alga: redactAlgaState(state(stored)) };
    expect(JSON.stringify(redacted)).not.toMatch(/mandate_secret|mandate_older|seti_secret|fp_secret|private/);
    const browser = classifyImport({ rows, ...redacted }).rows[0];
    expect(browser.methods.map((m) => [m.action, m.reason])).toEqual(server.methods.map((m) => [m.action, m.reason]));
    expect(browser.action).toBe(server.action);
    expect(browser.methods[0].reason).toBe(stored === mandate ? undefined : 'bank-authorization-update-required');
  });

  it('needs the account on both sides: redaction keeps the account stamp', () => {
    const stamped = { tenant_id: T, client_id: 'c1', billing_profile_id: 'p1', stripe_account_id: ACCOUNT };
    const cardCustomer = [customer('cus_1', { metadata: stamped, paymentMethods: [pm('pm_1', { metadata: stamped })] })];
    const rows = [row('r', 'c1', 'p1', 'cus_1')];
    const server = classifyImport({ rows, customers: cardCustomer, alga: alga() }).rows[0];
    const browser = classifyImport({ rows, customers: cardCustomer.map(redactCustomer), alga: redactAlgaState(alga()) }).rows[0];
    expect(redactAlgaState(alga()).accountId).toBe(ACCOUNT);
    expect(browser.needsCustomerStamp).toBe(false);
    expect(verdict(browser)).toBe(verdict(server));
  });

  it('fingerprints a row by its verdict, not by the other rows of the review', () => {
    const rows = [row('r', 'c1', 'p1', 'cus_1')];
    const before = classifyImport({ rows, customers, alga: state(mandate) }).rows[0];
    expect(rowFingerprint({ ...before, sharedWith: ['other'] })).toBe(rowFingerprint(before));
    const after = classifyImport({ rows, customers, alga: state('mandate_older') }).rows[0];
    expect(rowFingerprint(after)).not.toBe(rowFingerprint(before));
  });
});

describe('import helpers', () => {
  it('parses CSV with and without header, keeping each supplied line', () => {
    expect(parseImportCsv('client,billing_profile,customer_id\n"Acme, Inc",Default,cus_1'))
      .toEqual([{ client: 'Acme, Inc', profile: 'Default', customerId: 'cus_1', line: '"Acme, Inc",Default,cus_1' }]);
    expect(parseImportCsv('Acme,cus_9')).toEqual([{ client: 'Acme', profile: undefined, customerId: 'cus_9', line: 'Acme,cus_9' }]);
  });
  it('resolves names to a choice, keeping the client when only the profile is unknown', () => {
    const line = (client: string, profile?: string) => resolveImportTarget({ client, profile, customerId: 'cus_1', line: '' }, alga().profiles);
    expect(line('acme')).toEqual({ kind: 'profile', clientId: 'c1', billingProfileId: 'p1' });
    expect(line('c1', 'p1')).toEqual({ kind: 'profile', clientId: 'c1', billingProfileId: 'p1' });
    expect(line('acme', 'missing')).toEqual({ kind: 'unset', clientId: 'c1' });
    expect(line('nobody')).toEqual({ kind: 'unset' });
  });
  it('derives off-session evidence from succeeded setup/payment intents only', () => {
    const ev = offSessionEvidence(
      [{ status: 'succeeded', usage: 'off_session', payment_method: 'pm_a' }, { status: 'succeeded', usage: 'on_session', payment_method: 'pm_b' }, { status: 'canceled', usage: 'off_session', payment_method: 'pm_c' }] as any,
      [{ status: 'succeeded', setup_future_usage: 'off_session', payment_method: 'pm_d' }, { status: 'succeeded', setup_future_usage: null, payment_method: 'pm_e' }] as any,
    );
    expect([...ev].sort()).toEqual(['pm_a', 'pm_d']);
  });
  it('parks cards on authentication_required and hard declines only', () => {
    expect(shouldParkPaymentMethod('authentication_required')).toBe(true);
    expect(shouldParkPaymentMethod('card_declined', 'authentication_required')).toBe(true);
    expect(shouldParkPaymentMethod(undefined, undefined, false, true)).toBe(true);
    expect(shouldParkPaymentMethod('card_declined', 'insufficient_funds')).toBe(false);
    expect(shouldParkPaymentMethod('card_declined', 'stolen_card', true)).toBe(true);
  });
});

describe('Stripe bank account import classification', () => {
  const bank: StripePaymentMethodSnapshot = {
    id: 'pm_ach', type: 'us_bank_account', created: 50, metadata: {}, offSessionEvidence: false,
    bank: { customerId: 'cus_1', last4: '6789', name: 'Bank fixture', accountType: 'checking', fingerprint: null,
      evidence: { verification: 'verified', reason: null, setupIntentId: 'seti_ach',
        authorization: { mandateId: 'mandate_ach', acceptedAt: 1700000000, acceptanceType: 'online' } } },
  };
  function plan(methods: StripePaymentMethodSnapshot[], usd = true) {
    return classifyImport({ rows: [usd ? row('r', 'c1', 'p1', 'cus_1') : row('r', 'c2', 'p2', 'cus_1')],
      customers: [customer('cus_1', { defaultPaymentMethodId: 'pm_ach', paymentMethods: methods })], alga: alga() }).rows[0];
  }

  it('defaults and enrolls an eligible ACH-only USD customer with no card data', () => {
    const result = plan([bank]);
    expect(result.warnings).toEqual([]);
    expect(result).toMatchObject({ enrollable: true, enrollmentExternalPaymentMethodId: 'pm_ach' });
    expect(result.methods[0]).toMatchObject({ action: 'import', setAsDefault: true, scaRisk: false, brand: null, expMonth: null, expYear: null });
  });

  it('classifies mixed methods independently and keeps card SCA handling', () => {
    const result = plan([bank, pm('pm_card', { offSessionEvidence: false })]);
    expect(result.methods).toMatchObject([
      { action: 'import', type: 'card', scaRisk: true, setAsDefault: false },
      { action: 'import', type: 'us_bank_account', scaRisk: false, setAsDefault: true },
    ]);
  });

  it('shows ACH as import-only for a non-USD profile and keeps eligible cards available', () => {
    const result = plan([bank], false);
    expect(result.enrollable).toBe(false);
    expect(result.methods[0]).toMatchObject({ action: 'import', setAsDefault: false, usdRequiredForAutopay: true });
    expect(plan([bank, pm('pm_card')], false).enrollmentExternalPaymentMethodId).toBe('pm_card');
  });

  it.each([null, 'cus_other'])('excludes bank accounts without matching attachment (%s)', (customerId) => {
    expect(plan([{ ...bank, bank: { ...bank.bank!, customerId } }]).methods[0])
      .toMatchObject({ action: 'skip', reason: 'bank-not-attached' });
  });

  it('distinguishes pending verification from a missing usable mandate', () => {
    const pending = { ...bank, bank: { ...bank.bank!, customerId: null, evidence: {
      verification: 'pending' as const, reason: 'bank-verification-pending' as const, setupIntentId: 'seti_ach', authorization: null,
    } } };
    const noMandate = { ...bank, bank: { ...bank.bank!, evidence: {
      ...bank.bank!.evidence, reason: 'bank-mandate-unusable' as const, authorization: null,
    } } };
    expect(plan([pending]).methods[0]).toMatchObject({ action: 'skip', reason: 'bank-verification-pending' });
    expect(plan([noMandate]).methods[0]).toMatchObject({ action: 'skip', reason: 'bank-mandate-unusable' });
  });
});
