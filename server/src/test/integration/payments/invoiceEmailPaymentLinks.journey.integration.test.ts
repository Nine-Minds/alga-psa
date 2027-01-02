/**
 * Journey: invoice email payment links (direct MSP send) against the
 * Stripe-like emulator.
 *
 * P0 behavioral-matrix rows exercised here:
 *
 *  1. Direct Send Invoice Email with links: a finalized, unpaid invoice sent
 *     through the real `sendInvoiceEmailAction` carries a durable signed
 *     `/pay/<token>` URL (never a provider session URL) and an authenticated
 *     portal URL; no Checkout session exists until the link is clicked, and
 *     the click (`resolvePayLink`) mints one in the emulator, creating the
 *     Stripe customer with the billing-contact email; the PDF stays attached.
 *  2. Billing contact with a blank email falls through to `clients.billing_email`
 *     for BOTH delivery and Stripe customer creation; two direct sends reuse one
 *     active `invoice_payment_links` row and one emulator Checkout session
 *     once the emailed link is clicked.
 *  3. `checkout.sessions.create` operation fault: the email still carries the
 *     pay link; the click falls back (reason `unavailable`) and the logged
 *     error retains the emulator message.
 *  6. Tenant/ownership boundary: a portal user whose contact belongs to another
 *     client cannot obtain a payment link and the provider receives no request.
 *
 * The only mocked seams are auth/persona plumbing, the email transport
 * (captured instead of SMTP), PDF generation (returning a byte attachment),
 * and the CE→EE payment-module redirect (`@enterprise` → the real
 * `ee/server/src` implementation, matching the production webpack alias).
 */

import { beforeAll, afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Knex } from 'knex';
import knex from 'knex';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { featureFlags } from '@alga-psa/core/server';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator, { signStripePayload, type StripeEmulatorCore } from '@alga-psa/emulator-stripe';
import type { InvoiceLinkEligibilityFields } from '@alga-psa/billing/actions/invoiceEmailLinkContext';
import { PaymentLinkError } from '@alga-psa/billing/actions/paymentLinkError';
import { getSecret } from '../../../lib/utils/getSecret';

const DEFAULT_ACTOR_USER_ID = '00000000-0000-4000-8000-000000000001';
const MSP_ACTOR_USER_ID = '00000000-0000-4000-8000-000000000002';
const PORTAL_OWNER_USER_ID = '00000000-0000-4000-8000-000000000003';
const PORTAL_FOREIGN_USER_ID = '00000000-0000-4000-8000-000000000004';

let db: Knex;
let tenantId: string;
// The withAuth mock reads this at call time so each step runs as the right persona.
let activeActor: any;
// Captured emails from the mocked system provider.
const capturedEmails: Array<{ message: any; tenant?: string }> = [];

function tenantTable<Row extends object = Record<string, unknown>>(
  connection: Knex,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(connection, tenant).table<Row>(tableExpression);
}

function tenantRows(connection: Knex): Knex.QueryBuilder<Record<string, unknown>, Record<string, unknown>[]> {
  return tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn())
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getConnection: vi.fn(async () => db),
    requireTenantId: vi.fn(async () => tenantId),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db/admin', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db/admin')>(),
  getAdminConnection: vi.fn(async () => db),
}));

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null)
}));

// PaymentService / StripePaymentProvider read their connection through this seam.
vi.mock('server/src/lib/db/db', () => ({
  getConnection: vi.fn(async () => db),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

// The server vitest setup globally mocks the @alga-psa/auth barrel: its
// `withAuth` resolves the caller through `getCurrentUser` (see setup.ts). The
// persona is therefore driven by overriding that mock per test, exactly like
// the other journey tests do.
import { getCurrentUser } from '@alga-psa/auth';

// The billing payment-action layer resolves the actor through the separate
// `@alga-psa/auth/getCurrentUser` specifier (see billing authHelpers), so it
// needs its own persona-driving mock that reads the same activeActor.
vi.mock('@alga-psa/auth/getCurrentUser', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/auth/getCurrentUser')>('@alga-psa/auth/getCurrentUser');
  return {
    ...actual,
    getCurrentUser: vi.fn(async () => activeActor),
  };
});

function setActiveActor(user: any): void {
  activeActor = user;
  vi.mocked(getCurrentUser).mockImplementation(async () => user);
}

/**
 * Invoice emails carry a durable signed `/pay/<token>` URL, not a Checkout
 * session URL. This simulates the customer clicking the link in captured email
 * `emailIndex` by running the same decision logic the public /pay page runs.
 */
function extractPayLinkToken(emailIndex: number): string | null {
  const text = String(capturedEmails[emailIndex]?.message?.text ?? '');
  const match = text.match(/\/pay\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : null;
}

async function clickEmailedPayLink(emailIndex: number) {
  const token = extractPayLinkToken(emailIndex);
  if (!token) throw new Error(`Email ${emailIndex} carries no /pay link`);
  const { resolvePayLink } = await import('@alga-psa/billing/actions/payLinkResolver');
  return resolvePayLink(token);
}

// The billing payment-action layer dynamically imports the enterprise module;
// the production webpack alias maps @enterprise to ee/server/src when EDITION=ee,
// so point it at the real implementation for the test run as well.
vi.mock('@enterprise/lib/payments', async () => {
  const ee = await import('@ee/lib/payments');
  return {
    PaymentService: ee.PaymentService,
    createStripePaymentProvider: ee.createStripePaymentProvider,
  };
});

// Emulator credentials are fixtures, not secrets; the tenant secret path is
// short-circuited so the provider initializes against the emulator.
vi.mock('@alga-psa/core/secrets', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/core/secrets')>('@alga-psa/core/secrets');
  return {
    ...actual,
    getSecretProviderInstance: vi.fn(async () => ({
      getTenantSecret: vi.fn(async (_tenant: string, key: string) => {
        if (key === 'stripe_payment_secret_key') return 'sk_test_algasim';
        if (key === 'stripe_payment_webhook_secret') return 'whsec_algasim';
        return undefined;
      }),
      getAppSecret: vi.fn(async (key: string) => {
        if (key === 'stripe_secret_key') return 'sk_test_algasim';
        if (key === 'stripe_payment_webhook_secret' || key === 'stripe_webhook_secret') return 'whsec_algasim';
        if (key === 'stripe_publishable_key') return 'pk_test_algasim';
        return undefined;
      }),
    })),
  };
});

// Capture the outgoing invoice email instead of delivering it over SMTP.
vi.mock('@alga-psa/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/email')>();
  return {
    ...actual,
    TenantEmailService: {
      ...actual.TenantEmailService,
      getInstance: () => ({
        sendEmail: async (params: any) => {
          capturedEmails.push({
            message: {
              ...params,
              to: Array.isArray(params.to) ? params.to : [params.to],
            },
            tenant: params.tenantId,
          });
          return { success: true };
        },
      }),
    },
    SystemEmailProviderFactory: {
      getConfigFingerprint: () => 'test-capture',
      createProvider: vi.fn(async () => ({
        providerType: 'capture',
        sendEmail: async (message: any, tenant?: string) => {
          capturedEmails.push({ message, tenant });
          return { success: true };
        },
      })),
    },
  };
});

// Real PDF rendering is not needed here; the attachment bytes matter. The
// action imports createPDFGenerationService through the relative
// services/pdfGenerationService path, so mock that resolved module directly
// (a mock of the @alga-psa/billing/services barrel does not intercept it).
vi.mock('@alga-psa/billing/services/pdfGenerationService', () => ({
  createPDFGenerationService: vi.fn(() => ({
    generateAndStore: vi.fn(async () => ({ file_id: `file-${uuidv4()}` })),
  })),
  PDFGenerationService: class {},
  publishGeneratedDocumentsToClient: vi.fn(async () => {}),
}));

vi.mock('@alga-psa/billing/services', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/billing/services')>();
  return {
    ...actual,
    createPDFGenerationService: vi.fn(() => ({
      generateAndStore: vi.fn(async () => ({ file_id: `file-${uuidv4()}` })),
    })),
  };
});

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    downloadFile: vi.fn(async () => ({ buffer: Buffer.from('%PDF-1.4 journey-invoice-payment-links') })),
  },
}));

// Payment ledger transactions go through recordTransaction; the webhook path is
// covered by the Playwright spec, so keep this seam inert here.
vi.mock('server/src/lib/utils/transactionUtils', () => ({
  recordTransaction: vi.fn(async () => ({ transaction_id: uuidv4() })),
}));

// The direct send and payment actions never touch Redis; keep the publisher inert.
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
// Billing actions import the typed publishers directly; keep that module inert too (journey personas use
// non-uuid ids that the real workflow-event contract would reject).
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

// Capture server-side payment-link failures for the cause-retention assertion.
const loggerError = vi.fn();
const loggerWarn = vi.fn();
const loggerInfo = vi.fn();
const loggerDebug = vi.fn();
vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: (...args: unknown[]) => loggerInfo(...args),
    warn: (...args: unknown[]) => loggerWarn(...args),
    error: (...args: unknown[]) => loggerError(...args),
    debug: (...args: unknown[]) => loggerDebug(...args),
  },
}));

const HOOK_TIMEOUT = 240_000;

describe('journey: invoice email payment links against the Stripe emulator', () => {
  let host: EmulatorHost;
  let stripeBase: string;
  let stripeControlUrl: string;
  let stripeCore: StripeEmulatorCore;

  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.NODE_ENV = 'test';
    process.env.EDITION = 'ee';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_BASE_URL = 'http://localhost:3000';
    process.env.EMAIL_FROM = 'billing@msp.test';

    // A deterministic, disposable database shared by the DB-backed rows. The
    // CE and EE chains must run through ONE Knex migrator against a fresh
    // database (as the admin role, which is required for CREATE EXTENSION):
    // the combined list is executed in a single sorted sequence, so migrations
    // that depend on tables created by either chain resolve correctly.
    db = await bootstrapJourneyDb();

    tenantId = await ensureTenant(db);

    // Start the Stripe-like emulator in-process; its /v1 origin becomes the
    // SDK base URL before any provider is constructed.
    host = new EmulatorHost({
      emulators: [{ ...stripeEmulator, createCore: (env) => (stripeCore = stripeEmulator.createCore(env)) }],
      controlPort: 0, ports: { stripe: 0 },
    });
    const { controlPort, ports } = await host.start();
    stripeControlUrl = `http://127.0.0.1:${controlPort}`;
    stripeBase = `http://127.0.0.1:${ports.stripe}`;
    process.env.STRIPE_API_BASE_URL = stripeBase;
    process.env.STRIPE_SECRET_KEY = 'sk_test_algasim';
    // Tenant Stripe use is refused until the operator names the platform account,
    // which must differ from the account the emulator reports for the tenant key.
    vi.stubEnv('STRIPE_PLATFORM_ACCOUNT_ID', 'acct_platform_fixture');
    process.env.STRIPE_PAYMENT_WEBHOOK_SECRET = 'whsec_algasim';
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_algasim';

    // The suite shuffles tests; a default persona guards tests that somehow run
    // before any explicit assignment (every test overrides this anyway).
    setActiveActor({
      user_id: DEFAULT_ACTOR_USER_ID,
      user_type: 'internal',
      tenant: tenantId,
      roles: [{ role_name: 'Admin' }],
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await host?.stop();
    await db?.destroy();
  }, HOOK_TIMEOUT);

  describe('direct send with payment links enabled', () => {
    it('sends a finalized invoice with a Checkout URL and portal URL; the customer uses the billing contact email', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      const contactEmail = `contact-${uuidv4().slice(0, 8)}@acme.test`;

      await seedClientWithBillingContact(db, tenantId, clientId, contactEmail);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 25000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const result = await sendInvoiceEmailAction([invoiceId], '');
      expect(result, JSON.stringify(result)).toEqual({
        successCount: 1,
        failureCount: 0,
        results: [{ success: true, invoiceNumber: expect.stringContaining('INV-'), recipientEmail: contactEmail }],
      });

      // One email captured with the billing contact as recipient.
      expect(capturedEmails.length).toBe(1);
      const { message } = capturedEmails[capturedEmails.length - 1];
      expect(message.to).toEqual([{ email: contactEmail, name: 'Jane Billing' }]);

      // The PDF attachment survived the round-trip.
      const attachment = message.attachments[0];
      expect(attachment.filename).toContain('Invoice_INV-');
      expect(Buffer.isBuffer(attachment.content)).toBe(true);
      expect(attachment.content.toString('utf8')).toContain('%PDF-');

      // The email renders both CTAs: the durable /pay link and the portal
      // URL. Handlebars HTML-escapes attribute values, so the portal URL's
      // `&`/`=` render as entities; the plain-text form is unescaped.
      const html = String(message.html);
      const text = String(message.text);
      const escapedPortalUrl = 'http://localhost:3000/client-portal/billing?tab&#x3D;invoices&amp;invoiceId&#x3D;' + invoiceId;
      expect(html).toContain('client-portal/billing');
      expect(html).toContain(escapedPortalUrl);
      expect(html).toContain(invoiceId);
      expect(text).toContain('http://localhost:3000/client-portal/billing?tab=invoices&invoiceId=' + invoiceId);
      // The system template from the migration renders the localized CTA labels.
      expect(html).toContain('Pay now');
      expect(html).toContain('View invoice in client portal');

      // The payment CTA is the durable signed link, never a provider session URL.
      const payUrl = text.match(/http:\/\/localhost:3000\/pay\/[A-Za-z0-9_-]+/)?.[0];
      expect(payUrl).toBeDefined();
      expect(html).toContain(payUrl);
      expect(html).not.toContain(stripeBase);
      expect(text).not.toContain(stripeBase);
      expect(html).not.toContain('/checkout/sessions/');

      // Sending the email creates NO provider state: the session is minted on click.
      expect(await emulatorState('checkout-sessions')).toHaveLength(0);
      expect(await emulatorState('customers')).toHaveLength(0);

      // Clicking the durable link mints one Checkout session for this invoice
      // and redirects to its hosted URL; the customer uses the billing contact email.
      const resolution = await clickEmailedPayLink(0);
      const customers = await emulatorState('customers');
      expect(customers).toHaveLength(1);
      expect(customers[0].email).toBe(contactEmail);
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].metadata.invoice_id).toBe(invoiceId);
      expect(resolution).toEqual({ kind: 'redirect', url: sessions[0].url });
      expect(sessions[0].url).toContain(stripeBase);

      // The compatibility renderer must not duplicate the CTAs: the pay URL
      // appears exactly once in the decoded HTML and once in the decoded text.
      const decodedHtml = html.replace(/&#x3D;/gi, '=').replace(/&amp;/g, '&');
      expect(decodedHtml.split(payUrl!).length - 1).toBe(1);
      expect(text.split(payUrl!).length - 1).toBe(1);

      // The mapping table records the emulator customer for the client.
      const mappings = await tenantTable(db, tenantId, 'client_payment_customers')
        .where({ client_id: clientId, provider_type: 'stripe' });
      expect(mappings).toHaveLength(1);
      expect(mappings[0].email).toBe(contactEmail);
      expect(mappings[0].external_customer_id).toBe(customers[0].id);

      // One active DB payment link row for the invoice.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId, status: 'active' });
      expect(links).toHaveLength(1);
      expect(links[0].external_link_id).toBe(sessions[0].id);
    }, HOOK_TIMEOUT);

    it('falls through a blank billing-contact email to clients.billing_email and reuses one link across two sends and clicks', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      const billingEmail = `billing-${uuidv4().slice(0, 8)}@acme.test`;

      // The contact row exists but has a blank email; clients.billing_email wins.
      await seedClientWithBillingContact(db, tenantId, clientId, '');
      await tenantTable(db, tenantId, 'clients')
        .where({ client_id: clientId })
        .update({ billing_email: billingEmail });
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');

      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);
      expect(first.results[0].recipientEmail).toBe(billingEmail);
      const second = await sendInvoiceEmailAction([invoiceId], '');
      expect(second.successCount).toBe(1);
      expect(second.results[0].recipientEmail).toBe(billingEmail);

      // Both sends resolved the recipient from clients.billing_email.
      expect(capturedEmails).toHaveLength(2);
      expect(capturedEmails[0].message.to[0].email).toBe(billingEmail);
      expect(capturedEmails[1].message.to[0].email).toBe(billingEmail);

      // Both emails carry a /pay link and neither send touched the provider;
      // clicking each in turn reuses the one active session.
      expect(await emulatorState('checkout-sessions')).toHaveLength(0);
      await clickEmailedPayLink(0);
      await clickEmailedPayLink(1);

      // Sequential idempotency: exactly one active link row and exactly one
      // emulator session were created across both clicks.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId, status: 'active' });
      expect(links).toHaveLength(1);
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(links[0].external_link_id).toBe(sessions[0].id);

      // The Stripe customer for this client carries the resolved billing email.
      const customer = await tenantTable(db, tenantId, 'client_payment_customers')
        .where({ client_id: clientId, provider_type: 'stripe' })
        .first();
      expect(customer?.email).toBe(billingEmail);
    }, HOOK_TIMEOUT);

    it('deterministically sends to the chosen active billing location when multiple billing locations and a default exist', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      const chosenBillingEmail = `chosen-billing-${uuidv4().slice(0, 8)}@acme.test`;
      const otherBillingEmail = `other-billing-${uuidv4().slice(0, 8)}@acme.test`;
      const defaultEmail = `default-${uuidv4().slice(0, 8)}@acme.test`;
      const tiedCreatedAt = new Date('2025-01-01T00:00:00.000Z');

      await seedClientRow(db, tenantId, clientId, 'Duplicate Locations');
      await tenantTable(db, tenantId, 'client_locations')
        .where({ client_id: clientId })
        .update({
          is_billing_address: false,
          is_default: true,
          email: defaultEmail,
          created_at: new Date('2024-01-01T00:00:00.000Z'),
        });

      // All billing rows have the same creation time. The first ordered row is
      // invalid and is skipped; location_id then chooses the first valid row,
      // while billing precedence keeps it ahead of the older default location.
      await seedClientLocation(db, tenantId, clientId, {
        locationId: '00000000-0000-4000-8000-000000000000',
        email: 'not-an-email',
        isBilling: true,
        isDefault: false,
        createdAt: tiedCreatedAt,
      });
      await seedClientLocation(db, tenantId, clientId, {
        locationId: '00000000-0000-4000-8000-000000000002',
        email: otherBillingEmail,
        isBilling: true,
        isDefault: false,
        createdAt: tiedCreatedAt,
      });
      await seedClientLocation(db, tenantId, clientId, {
        locationId: '00000000-0000-4000-8000-000000000001',
        email: chosenBillingEmail,
        isBilling: true,
        isDefault: false,
        createdAt: tiedCreatedAt,
      });
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 18000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const result = await sendInvoiceEmailAction([invoiceId], '');
      expect(result.successCount).toBe(1);
      expect(result.results[0].recipientEmail).toBe(chosenBillingEmail);
      expect(capturedEmails[0].message.to).toEqual([{ email: chosenBillingEmail, name: expect.any(String) }]);

      // Sending creates no provider state: the Stripe customer and Checkout
      // session are created when the emailed /pay link is clicked.
      expect(capturedEmails).toHaveLength(1);
      expect(await emulatorState('customers')).toHaveLength(0);
      expect(await emulatorState('checkout-sessions')).toHaveLength(0);

      const resolution = await clickEmailedPayLink(0);
      expect(resolution.kind).toBe('redirect');

      // The customer created at click time carries the chosen billing email.
      const customers = await emulatorState('customers');
      expect(customers).toHaveLength(1);
      expect(customers[0].email).toBe(chosenBillingEmail);
      expect(await emulatorState('checkout-sessions')).toHaveLength(1);
    }, HOOK_TIMEOUT);

    it.each([false, true])('replaces ordinary Checkout with a PaymentIntent after a balance change (AlgaPay flag %s)', async (enabled) => {
      await resetSharedState();
      const { featureFlags } = await import('@alga-psa/core/server');
      // Send through the same local email path regardless of other AlgaPay fixtures in this suite.
      featureFlags.setOverride('alga-pay', false);
      onTestFinished(() => featureFlags.clearOverride('alga-pay'));
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `balance-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      featureFlags.setOverride('alga-pay', enabled);
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.amount_total).toBe(32000);
      expect(originalSession.status).toBe('open');

      // A declined attempt leaves the session open with an associated intent.
      await controlPost('actions/fail-session', { sessionId: originalSession.id });
      const [attemptedSession] = await emulatorState('checkout-sessions');
      expect(attemptedSession).toMatchObject({ status: 'open', payment_intent: expect.stringMatching(/^pi_/) });
      const { StripePaymentProvider } = await import('@ee/lib/payments');
      const lookup = vi.spyOn(StripePaymentProvider.prototype, 'getPaymentLinkStatus');
      onTestFinished(() => { lookup.mockRestore(); });
      // Rolled back, replacement needs only the expire call. With AlgaPay on,
      // closure is read back from Stripe before a replacement is created.
      if (!enabled) {
        await controlPost('faults/operation-fault/arm', {
          operation: 'checkout.sessions.retrieve',
          status: 400,
          code: 'api_error',
          message: 'Checkout outcome lookup unavailable',
          remaining: 5,
        });
      }

      // The current payable amount becomes 32,000 - 3,000 credit - 5,000
      // prior payment = 24,000 cents while the first link is still active.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      const secondClick = await clickEmailedPayLink(0);

      const sessions = await emulatorState('checkout-sessions');
      const expiredSession = sessions.find((session) => session.id === originalSession.id);
      const replacementSession = sessions.find((session) => session.id !== originalSession.id);
      expect(expiredSession).toMatchObject({ status: 'expired', payment_intent: attemptedSession.payment_intent });

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      const staleLink = links.find((link) => link.external_link_id === originalSession.id);
      const replacementLink = links.find((link) => link.external_link_id === replacementSession?.id);
      expect(staleLink?.status).toBe('expired');
      if (enabled) expect(lookup).toHaveBeenCalledWith(originalSession.id);
      else expect(lookup).not.toHaveBeenCalled();
      expect(sessions).toHaveLength(2);
      expect(links).toHaveLength(2);
      expect(replacementSession).toMatchObject({ status: 'open', amount_total: 24000 });
      expect(staleLink?.metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 24000,
      });
      expect(replacementLink?.status).toBe('active');
      expect(Number(replacementLink?.amount)).toBe(24000);

      // The original email's durable link now resolves to the replacement session.
      const emailHtml = String(capturedEmails[0].message.html);
      expect(emailHtml).toContain('/pay/');
      expect(emailHtml).not.toContain(originalSession.url);
      expect(emailHtml).not.toContain(replacementSession?.url);
      expect(secondClick).toEqual({ kind: 'redirect', url: replacementSession?.url });
    }, HOOK_TIMEOUT);

    it('still emails the durable link when Checkout creation fails; the click degrades to the portal fallback with the cause retained', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `fault-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 15000);
      await upsertProviderConfig(db, tenantId);

      // The emulator's checkout.sessions.create fails with a Stripe envelope.
      // The Stripe SDK retries 5xx responses, so arm the fault across enough
      // attempts that every retry fails and no session can be created.
      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.create',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      loggerError.mockClear();
      const result = await sendInvoiceEmailAction([invoiceId], '');
      expect(result.successCount).toBe(1);

      // The email no longer depends on the provider: it carries the durable
      // link plus the portal CTA, and the outage cannot leak a broken session URL.
      expect(capturedEmails).toHaveLength(1);
      const { message } = capturedEmails[capturedEmails.length - 1];
      const html = String(message.html);
      expect(html).toContain('client-portal/billing');
      expect(html).toContain(invoiceId);
      expect(html).toContain('/pay/');
      expect(html).not.toContain(stripeBase);
      expect(html).not.toContain('/checkout/sessions/');

      // The click hits the outage: friendly fallback pointing at the portal, no
      // session survived the retried failures, and no link row was persisted.
      const resolution = await clickEmailedPayLink(0);
      expect(resolution).toMatchObject({ kind: 'fallback', reason: 'unavailable' });
      expect((resolution as { portalUrl: string | null }).portalUrl).toContain('client-portal/billing');
      expect(await emulatorState('checkout-sessions')).toHaveLength(0);
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(0);

      // The server-side failure retained the emulator's message.
      expect(loggerError).toHaveBeenCalled();
      const paymentCall = loggerError.mock.calls.find((call) => String(call[0]).includes('Failed to resolve payment link'));
      expect(paymentCall).toBeDefined();
      const logged = paymentCall![1];
      const errorField = (logged as any).error;
      expect(String(errorField?.message ?? errorField)).toContain('Simulated Stripe outage');
    }, HOOK_TIMEOUT);

    it('surfaces a portal provider failure as PaymentLinkError with the cause retained', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `portal-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 15000);
      await upsertProviderConfig(db, tenantId);

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);

      // The emulator's checkout.sessions.create fails; the SDK retries 5xx
      // responses, so arm the fault across enough attempts to exhaust every retry.
      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.create',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      loggerError.mockClear();
      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('payment_link_creation_failed');
      expect(result.error?.retryable).toBe(true);
      // The browser receives only the stable safe message, never provider internals.
      expect(result.error?.message).toBe('We could not start the payment. Please try again.');

      // The billing-action boundary rethrew the provider failure as a typed
      // `PaymentLinkError` whose native `cause` is the original exception. It is
      // logged server-side as an error object and never serialized to the client.
      const portalCall = loggerError.mock.calls.find((call) =>
        String(call[0]).includes('[ClientPayment] Failed to get payment link')
      );
      expect(portalCall).toBeDefined();
      const thrown = (portalCall![1] as { error?: unknown }).error;
      expect(thrown).toBeInstanceOf(PaymentLinkError);
      expect((thrown as PaymentLinkError).code).toBe('payment_link_creation_failed');
      expect((thrown as PaymentLinkError).cause).toBeTruthy();
      const causeMessage =
        ((thrown as PaymentLinkError).cause as Error | undefined)?.message ??
        String((thrown as PaymentLinkError).cause);
      expect(causeMessage).toContain('Simulated Stripe outage');
    }, HOOK_TIMEOUT);

    it('does not create a payment link or call the provider for a foreign client, and discloses no invoice data', async () => {
      await resetSharedState();
      // Owner client + owned invoice.
      const ownerClientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, ownerClientId, `owner-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, ownerClientId, invoiceId, 5000);

      // Another client whose portal user tries to pay the owner's invoice.
      const foreignClientId = uuidv4();
      const contactId = uuidv4();
      await seedClientRow(db, tenantId, foreignClientId, 'Other Corp');
      await tenantTable(db, tenantId, 'contacts').insert({
        contact_name_id: contactId,
        tenant: tenantId,
        full_name: 'Other Contact',
        email: `other-${uuidv4().slice(0, 8)}@acme.test`,
        client_id: foreignClientId,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await upsertProviderConfig(db, tenantId);

      const sessionsBefore = (await emulatorState('checkout-sessions')).length;
      setActiveActor({
        user_id: PORTAL_FOREIGN_USER_ID,
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('access_denied');
      // The safe browser-facing message discloses no invoice or client data.
      expect(result.error?.message).toBe('Access denied');
      expect(result.error?.retryable).toBe(false);

      // The provider never saw the request and no link/ledger row changed.
      expect((await emulatorState('checkout-sessions')).length).toBe(sessionsBefore);
      expect(await tenantTable(db, tenantId, 'invoice_payment_links').where({ invoice_id: invoiceId })).toHaveLength(0);
      expect(await tenantTable(db, tenantId, 'client_payment_customers').where({ client_id: ownerClientId })).toHaveLength(0);
    }, HOOK_TIMEOUT);
  });

  async function seedDirectCollectionInvoice(delegated: boolean) {
    await resetSharedState();
    const clientId = uuidv4();
    const invoiceId = uuidv4();
    const profileId = uuidv4();
    const methodId = uuidv4();
    const connectionId = uuidv4();
    const mappingId = uuidv4();
    const delegationId = uuidv4();
    const rows = (table: string) => tenantTable(db, tenantId, table);
    await seedClientWithBillingContact(db, tenantId, clientId, `autopay-${clientId}@example.test`);
    await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 15_000);
    await upsertProviderConfig(db, tenantId);
    await rows('payment_provider_configs').where({ provider_type: 'stripe' })
      .update({ settings: JSON.stringify({ autopayEnabled: true }) });
    await rows('client_billing_profiles').insert({
      tenant: tenantId, billing_profile_id: profileId, client_id: clientId, name: 'Autopay', is_default: true,
    });
    await rows('invoices').where({ invoice_id: invoiceId }).update({ billing_profile_id: profileId });
    await rows('payment_methods').insert({
      tenant: tenantId, payment_method_id: methodId, billing_profile_id: profileId, provider_type: 'stripe',
      type: 'credit_card', last4: '4242', status: 'active', external_payment_method_id: `pm_${methodId}`, external_customer_id: `cus_${clientId}`,
    });
    await rows('billing_profile_autopay').insert({
      tenant: tenantId, billing_profile_id: profileId, client_id: clientId, payment_method_id: methodId, is_enabled: true,
    });
    if (delegated) {
      await rows('algapay_connections').insert({
        tenant: tenantId, connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenantId, status: 'ready',
      });
      await rows('algapay_merchant_mappings').insert({
        tenant: tenantId, connection_id: connectionId, mapping_id: mappingId, merchant_ref: mappingId, provider: 'stripe',
      });
      await rows('algapay_invoice_delegations').insert({
        tenant: tenantId, connection_id: connectionId, mapping_id: mappingId, delegation_id: delegationId, invoice_id: invoiceId,
        merchant_ref: mappingId, provider: 'stripe', state: 'open', remote_request_id: 'request_fixture', revision: 1,
        effective_amount_minor: 15_000, authority_expires_at: new Date(Date.now() + 3_600_000),
      });
    }
    return { clientId, invoiceId, profileId, connectionId, delegationId, rows };
  }

  async function acknowledgeFixtureAmendment(delegationId: string, amount: number) {
    await db.transaction(async (trx) => {
      await tenantTable(trx, tenantId, 'algapay_command_outbox')
        .where({ delegation_id: delegationId, operation: 'payment_request.amend', status: 'pending' })
        .update({ status: 'succeeded' });
      await tenantTable(trx, tenantId, 'algapay_invoice_delegations').where({ delegation_id: delegationId })
        .update({ effective_amount_minor: amount, pending_amount_minor: null, revision: 2, coordination_state: {} });
    });
  }

  it('keeps a direct mandate idle until a competing AlgaPay attempt releases and the balance aligns', async () => {
    const { invoiceId, connectionId, delegationId, rows } = await seedDirectCollectionInvoice(true);
    const reservationId = uuidv4();
    await rows('algapay_attempt_reservations').insert({
      tenant: tenantId, connection_id: connectionId, delegation_id: delegationId, reservation_id: reservationId,
      attempt_ref: reservationId, revision: 1, amount_minor: 15_000, currency_code: 'USD',
      status: 'reserved', expires_at: new Date(Date.now() + 3_600_000),
    });

    const attempts = rows('invoice_autopay_attempts').where({ invoice_id: invoiceId });
    const reservation = rows('algapay_attempt_reservations').where({ reservation_id: reservationId });
    const delegation = rows('algapay_invoice_delegations').where({ delegation_id: delegationId });
    const { AutopayService } = await import('@ee/lib/payments/AutopayService');
    const { PaymentService } = await import('@ee/lib/payments');
    const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
    // The wire emulator handles Checkout sessions. Emulate the saved-method
    // Intent here while retaining the service's submission-time verifier.
    const submit = vi.fn();
    const charge = vi.spyOn(StripePaymentProvider.prototype, 'chargeSavedPaymentMethod').mockImplementation(async (request, verifyAmount) => {
      const amount = verifyAmount ? await verifyAmount() : request.amount;
      if (amount === null) return null;
      submit(amount);
      return { status: 'processing', paymentIntentId: 'pi_fixture' };
    });
    featureFlags.setOverride('alga-pay', true);
    try {
      const service = await AutopayService.create(tenantId);
      const checkout = await PaymentService.create(tenantId);
      for (const status of ['reserved', 'confirmed']) {
        await reservation.clone().update({ status });
        expect(await service.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
        expect(await attempts.clone()).toHaveLength(0);
      }
      await reservation.clone().update({ status: 'released' });
      const originalLink = await checkout.getOrCreatePaymentLink(invoiceId);
      expect(originalLink?.url).toBeTruthy();
      const scheduled = await service.prepareInvoiceAutopay(invoiceId);
      expect(scheduled).toHaveProperty('attemptId');
      if (!('attemptId' in scheduled)) throw new Error('Expected a scheduled direct attempt');

      await rows('algapay_attempt_reservations').insert({
        tenant: tenantId, connection_id: connectionId, delegation_id: delegationId, attempt_ref: uuidv4(),
        revision: 1, amount_minor: 15_000, currency_code: 'USD', status: 'confirmed', expires_at: new Date(Date.now() + 3_600_000),
      });
      expect(await service.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await checkout.getActivePaymentLink(invoiceId)).toBeNull();
      expect(await service.executeAttempt(scheduled.attemptId)).toEqual({ status: 'cancelled', reason: 'not_direct_owner' });
      expect(await attempts.clone().first()).toMatchObject({ status: 'cancelled', amount: 15_000 });
      expect(charge).not.toHaveBeenCalled();

      await rows('algapay_attempt_reservations').where({ delegation_id: delegationId, status: 'confirmed' }).update({ status: 'released' });
      await rows('invoices').where({ invoice_id: invoiceId }).update({ credit_applied: 5_000 });
      expect(await service.prepareInvoiceAutopay(invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
      expect(await checkout.getActivePaymentLink(invoiceId)).toBeNull();
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await emulatorState('checkout-sessions')).toEqual([expect.objectContaining({ amount_total: 15_000, status: 'open' })]);

      await delegation.clone().update({ effective_amount_minor: 10_000, revision: 2 });
      expect(await checkout.getActivePaymentLink(invoiceId)).toBeNull();
      const currentLink = await checkout.getOrCreatePaymentLink(invoiceId);
      expect(currentLink?.url).toBeTruthy();
      expect(currentLink?.url).not.toBe(originalLink?.url);
      expect(await emulatorState('checkout-sessions')).toEqual(expect.arrayContaining([
        expect.objectContaining({ amount_total: 15_000, status: 'expired' }),
        expect.objectContaining({ amount_total: 10_000, status: 'open' }),
      ]));
      const replacement = await service.prepareInvoiceAutopay(invoiceId);
      expect(replacement).toHaveProperty('attemptId');
      if (!('attemptId' in replacement)) throw new Error('Expected a direct attempt for the remainder');
      expect(await service.executeAttempt(replacement.attemptId)).toMatchObject({ status: 'processing' });
      expect(await service.executeAttempt(replacement.attemptId)).toMatchObject({ status: 'processing' });
      expect(submit).toHaveBeenCalledExactlyOnceWith(10_000);
      expect(await checkout.getActivePaymentLink(invoiceId)).toBeNull();
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await attempts.clone().where({ attempt_id: replacement.attemptId }).first()).toMatchObject({
        status: 'processing', amount: 10_000, payment_intent_id: 'pi_fixture',
      });
    } finally {
      charge.mockRestore();
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each(['authenticated', 'signed'])('serializes competing Checkout requests when %s starts first', async (firstRoute) => {
    const { clientId, invoiceId, profileId, delegationId, rows } = await seedDirectCollectionInvoice(true);
    const { PaymentService } = await import('@ee/lib/payments');
    const { AutopayService } = await import('@ee/lib/payments/AutopayService');
    const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
    const { issuePaymentLinkToken } = await import('@alga-psa/billing/lib/payments/paymentLinkToken');
    const { resolvePayLink } = await import('@alga-psa/billing/actions/payLinkResolver');
    const { getClientPortalInvoicePaymentLink } = await import('@alga-psa/client-portal/actions/clientPaymentActions');
    const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
    const { creditId } = await seedClientCredit(db, tenantId, clientId, 15_000);
    await rows('credit_tracking').where({ credit_id: creditId }).update({ billing_profile_id: profileId });
    const contact = await rows('contacts').where({ client_id: clientId }).first();
    const portalActor = { user_id: PORTAL_OWNER_USER_ID, user_type: 'client', tenant: tenantId, contact_id: contact.contact_name_id, roles: [] };
    const staffActor = { user_id: MSP_ACTOR_USER_ID, user_type: 'internal', tenant: tenantId, roles: [{ role_name: 'Admin' }] };
    const { token } = issuePaymentLinkToken({ tenantId, invoiceId, lifetimeHours: 24 });
    const authenticated = () => getClientPortalInvoicePaymentLink(invoiceId);
    const signed = () => resolvePayLink(token);
    const links = rows('invoice_payment_links').where({ invoice_id: invoiceId });

    async function raceCheckout(amount: number, checkHistoricalClaim: boolean) {
      setActiveActor(portalActor);
      const boundary = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const create = StripePaymentProvider.prototype.createPaymentLink;
      const serialized = vi.spyOn(StripePaymentProvider.prototype, 'createPaymentLink').mockImplementationOnce(function (this: InstanceType<typeof StripePaymentProvider>, request) {
        const reserve = request.reserveCheckout;
        return create.call(this, {
          ...request,
          reserveCheckout: reserve && (async () => {
            const id = await reserve();
            boundary.resolve();
            await resume.promise;
            return id;
          }),
        });
      });
      const pay = firstRoute === 'authenticated' ? authenticated() : signed();
      try {
        await Promise.race([boundary.promise, pay.then(() => { throw new Error('Checkout never reached Stripe submission'); })]);
        if (firstRoute === 'authenticated') {
          expect(await signed()).toMatchObject({ kind: 'fallback' });
        } else {
          expect(await authenticated()).toMatchObject({ success: false });
        }
        expect((await emulatorState('checkout-sessions')).filter((session) => session.status === 'open')).toHaveLength(0);
        const claims = await links.clone().where({ status: 'checkout_creating' });
        expect(claims).toHaveLength(1);
        const claim = links.clone().where({ link_id: claims[0].link_id });
        expect(Number(claims[0].amount)).toBe(amount);

        if (checkHistoricalClaim) {
          // Both entry points must honor the historical creation state.
          await claim.clone().update({ status: 'creating' });
          expect(await signed()).toMatchObject({ kind: 'fallback' });
          expect(await authenticated()).toMatchObject({ success: false });
          setActiveActor(staffActor);
          const autopay = await AutopayService.create(tenantId);
          for (const status of ['creating', 'checkout_creating']) {
            await claim.clone().update({ status });
            expect(await autopay.prepareInvoiceAutopay(invoiceId)).toMatchObject({ status: 'skip' });
            for (const credit of [5_000, 15_000]) {
              expect(await applyCreditToInvoice(clientId, invoiceId, credit))
                .toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
            }
          }
        }

        resume.resolve();
        const result = await pay;
        const active = (await emulatorState('checkout-sessions')).filter((session) => session.status === 'open');
        expect(active).toEqual([expect.objectContaining({ amount_total: amount })]);
        const [session] = active;
        expect(session.url).toBeTruthy();
        expect(result).toMatchObject(firstRoute === 'authenticated'
          ? { success: true, data: { paymentUrl: session.url } }
          : { kind: 'redirect', url: session.url });
        expect(await claim.first()).toMatchObject({ external_link_id: session.id, url: session.url, status: 'active' });
        return session;
      } finally {
        resume.resolve();
        await pay.catch(() => undefined);
        serialized.mockRestore();
      }
    }

    featureFlags.setOverride('alga-pay', true);
    try {
      const first = await raceCheckout(15_000, true);
      setActiveActor(staffActor);
      expect(await applyCreditToInvoice(clientId, invoiceId, 5_000)).toBeUndefined();
      expect(stripeCore.getCheckoutSession(first.id).status).toBe('expired');
      expect(await resolvePayLink(token)).toMatchObject({ kind: 'fallback' });
      // Simulate the accepted AlgaPay amendment. Until this acknowledgement
      // both the signed link and direct checkout are blocked by the guard.
      await acknowledgeFixtureAmendment(delegationId, 10_000);
      await raceCheckout(10_000, false);
      setActiveActor(staffActor);
      expect(await applyCreditToInvoice(clientId, invoiceId, 10_000)).toBeUndefined();
      setActiveActor(portalActor);
      const [portal, signedLink] = await Promise.all([authenticated(), signed()]);
      expect(portal).toMatchObject({ success: false });
      expect(signedLink).toMatchObject({ kind: 'fallback' });
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(2);
      expect(sessions.every((session) => session.status === 'expired')).toBe(true);
      const paid = await rows('invoices').where({ invoice_id: invoiceId }).first();
      expect(paid.status).toBe('paid');
      expect(Number(paid.credit_applied)).toBe(15_000);
      expect(await (await PaymentService.create(tenantId)).getOrCreatePaymentLink(invoiceId)).toBeNull();
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it('releases a definitively rejected Checkout reservation and retries the current balance', async () => {
    const { invoiceId, rows } = await seedDirectCollectionInvoice(false);
    const { PaymentService } = await import('@ee/lib/payments');
    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.create',
        status: 400,
        code: 'invalid_request_error',
        message: 'Checkout request rejected before creation',
        remaining: 1,
      });

      await expect(checkout.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Checkout request rejected before creation');
      expect(await emulatorState('checkout-sessions')).toHaveLength(0);
      expect(await rows('invoice_payment_links').where({ invoice_id: invoiceId })).toHaveLength(0);

      await rows('invoices').where({ invoice_id: invoiceId }).update({ credit_applied: 5_000 });
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      expect(link).toBeTruthy();
      expect(await emulatorState('checkout-sessions')).toEqual([
        expect.objectContaining({ id: link!.externalLinkId, status: 'open', amount_total: 10_000 }),
      ]);
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each(['checkout_creating', 'creating'])('keeps a lost %s Checkout held through rollback until exact expiry', async (creationStatus) => {
    const { invoiceId, rows } = await seedDirectCollectionInvoice(false);
    const { PaymentService } = await import('@ee/lib/payments');
    const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
    const create = vi.spyOn(StripePaymentProvider.prototype, 'createPaymentLink').mockImplementationOnce(async (request) => {
      const reservationId = await request.reserveCheckout!();
      stripeCore.createCheckoutSession({
        mode: 'payment', line_items: [], amount: request.amount, currency: request.currency,
        metadata: {
          ...request.metadata,
          [creationStatus === 'creating' ? 'psa_checkout_reservation' : 'payment_link_id']: reservationId,
        },
      }, stripeBase);
      throw new Error('Checkout response lost');
    });

    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      const local = rows('invoice_payment_links').where({ invoice_id: invoiceId });
      await expect(checkout.getOrCreatePaymentLink(invoiceId)).rejects.toThrow('Checkout response lost');
      expect(await local.clone().first()).toMatchObject({ status: 'checkout_creating' });
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      if (creationStatus === 'creating') await local.clone().update({ status: creationStatus });
      featureFlags.setOverride('alga-pay', false);
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      const [open] = await emulatorState('checkout-sessions');
      expect(open.status).toBe('open');

      const event = stripeCore.expireSession(open.id);
      const claim = await local.clone().first();
      const lookup = vi.spyOn(StripePaymentProvider.prototype, 'getPaymentLinkStatus').mockResolvedValueOnce(null);
      try {
        expect(await deliverStripeWebhook(event, 503)).toMatchObject({ processed: false });
        expect(await local.clone().first()).toMatchObject({
          link_id: claim.link_id, external_link_id: claim.external_link_id, status: creationStatus,
        });
        expect(await rows('payment_webhook_events').where({ external_event_id: event.id }).first())
          .toMatchObject({ processed: false });
      } finally {
        lookup.mockRestore();
      }
      expect(await deliverStripeWebhook(event)).toMatchObject({ processed: true });
      expect(await local.clone().first()).toMatchObject({ external_link_id: open.id, status: 'expired' });
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toHaveProperty('url');
      expect(await deliverStripeWebhook(event)).toMatchObject({ processed: true, paymentRecorded: false });
      expect((await emulatorState('checkout-sessions')).filter((session) => session.status === 'open')).toHaveLength(1);
    } finally {
      create.mockRestore();
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each([
    ['failed', false], ['processing', false], ['succeeded', false],
    ['failed', true], ['processing', true], ['succeeded', true],
  ] as const)('holds manual credits through a %s direct debit (delegated=%s)', async (outcome, delegated) => {
    const { clientId, invoiceId, profileId, delegationId, rows } = await seedDirectCollectionInvoice(delegated);
    if (delegated) {
      expect(await rows('algapay_attempt_reservations').where({ delegation_id: delegationId })).toHaveLength(0);
    }
    const { creditId } = await seedClientCredit(db, tenantId, clientId, 15_000);
    await rows('credit_tracking').where({ credit_id: creditId }).update({ billing_profile_id: profileId });
    setActiveActor({ user_id: MSP_ACTOR_USER_ID, user_type: 'internal', tenant: tenantId, roles: [{ role_name: 'Admin' }] });
    const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
    const { AutopayService } = await import('@ee/lib/payments/AutopayService');
    const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
    const boundary = Promise.withResolvers<number | null>();
    const resume = Promise.withResolvers<void>();
    const charge = vi.spyOn(StripePaymentProvider.prototype, 'chargeSavedPaymentMethod').mockImplementationOnce(async (_request, verify) => {
      const amount = await verify!();
      boundary.resolve(amount);
      await resume.promise;
      if (outcome === 'processing') throw new Error('Connection lost after possible Stripe submission');
      return { status: outcome, paymentIntentId: 'pi_debit_fixture' };
    });

    featureFlags.setOverride('alga-pay', true);
    let execution: ReturnType<InstanceType<typeof AutopayService>['executeAttempt']> | undefined;
    try {
      const autopay = await AutopayService.create(tenantId);
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      if (!('attemptId' in attempt)) throw new Error('Expected a scheduled debit');
      execution = autopay.executeAttempt(attempt.attemptId);
      expect(await Promise.race([boundary.promise, execution.then(() => { throw new Error('Debit never reached Stripe submission'); })])).toBe(15_000);
      for (const amount of [5_000, 15_000]) {
        expect(await applyCreditToInvoice(clientId, invoiceId, amount)).toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
      }
      expect(Number((await rows('credit_tracking').where({ credit_id: creditId }).first()).remaining_amount)).toBe(15_000);
      resume.resolve();
      expect(await execution).toMatchObject({ status: outcome });
      if (outcome === 'failed') {
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000)).toBeUndefined();
        expect(Number((await rows('invoices').where({ invoice_id: invoiceId }).first()).credit_applied)).toBe(5_000);
      } else if (outcome === 'succeeded') {
        expect(await autopay.executeAttempt(attempt.attemptId)).toMatchObject({ status: 'succeeded' });
        expect((await rows('invoice_payments').where({ invoice_id: invoiceId })).map((row) => Number(row.amount))).toEqual([15_000]);
      } else {
        if (delegated) {
          featureFlags.setOverride('alga-pay', false);
          // The wire emulator has no PaymentIntent search endpoint. Keep the
          // recovery decision real and supply an inconclusive search result.
          const lookup = vi.spyOn(StripePaymentProvider.prototype, 'retrieveAttemptPaymentIntent').mockResolvedValueOnce(null);
          try {
            expect(await autopay.reconcileAttempt(attempt.attemptId, true)).toMatchObject({ status: 'unresolved' });
            expect(lookup).toHaveBeenCalledExactlyOnceWith(attempt.attemptId);
          } finally {
            lookup.mockRestore();
          }
        }
        expect(await applyCreditToInvoice(clientId, invoiceId, 15_000)).toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
      }
      expect(charge).toHaveBeenCalledTimes(1);
    } finally {
      resume.resolve();
      await execution?.catch(() => undefined);
      charge.mockRestore();
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each([
    { rollback: false, failureFirst: false },
    { rollback: true, failureFirst: false },
    { rollback: true, failureFirst: true },
  ])('releases only a definitively failed asynchronous Checkout (%j)', async ({ rollback, failureFirst }) => {
    const { clientId, invoiceId, profileId, rows } = await seedDirectCollectionInvoice(false);
    const { creditId } = await seedClientCredit(db, tenantId, clientId, 15_000);
    await rows('credit_tracking').where({ credit_id: creditId }).update({ billing_profile_id: profileId });
    setActiveActor({ user_id: MSP_ACTOR_USER_ID, user_type: 'internal', tenant: tenantId, roles: [{ role_name: 'Admin' }] });
    const { PaymentService } = await import('@ee/lib/payments');
    const { AutopayService } = await import('@ee/lib/payments/AutopayService');
    const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
    const { getAlgaPayInvoiceEmailCollection } = await import('@alga-psa/billing/services/algapay/hostedLinkResolver');
    const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      const autopay = await AutopayService.create(tenantId);
      const provider = new StripePaymentProvider(tenantId);
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!link) throw new Error('Expected direct Checkout');
      const session = stripeCore.getCheckoutSession(link.externalLinkId);
      const localLink = rows('invoice_payment_links').where({ link_id: link.paymentLinkId });
      if (rollback) {
        featureFlags.setOverride('alga-pay', false);
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000))
          .toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
        // Simulate a guarded session issued before the local marker was added.
        await localLink.clone().update({ metadata: { payment_intent: null } });
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000))
          .toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
        expect(stripeCore.getCheckoutSession(session.id).status).toBe('open');
      }
      const failed = stripeCore.failSession(session.id);
      const intent = stripeCore.paymentIntents.get(session.payment_intent!)!;
      Object.assign(session, { status: 'complete', payment_status: 'unpaid' });
      intent.status = 'processing';
      const deliver = (type: string, record = session, id = uuidv4()) => checkout.processWebhookEvent(
        provider.parseWebhookEvent(JSON.stringify({ id, type, data: { object: record } })),
      );
      if (rollback) {
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000))
          .toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
      }
      if (!failureFirst) await deliver('checkout.session.completed');
      else {
        expect(await deliver('checkout.session.async_payment_failed')).toMatchObject({ success: false });
      }
      expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
      expect((await getAlgaPayInvoiceEmailCollection(db, tenantId, invoiceId, 'reminder')).reason).toBe('payment_pending');
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toMatchObject({ status: 'skip' });
      for (const amount of [5_000, 15_000]) {
        expect(await applyCreditToInvoice(clientId, invoiceId, amount)).toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
      }

      for (const status of ['processing', 'requires_action', 'succeeded'] as const) {
        intent.status = status;
        await deliver('checkout.session.async_payment_failed');
        expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
      }
      intent.status = 'requires_payment_method';
      await deliver('checkout.session.async_payment_failed', { ...session, payment_intent: 'pi_mismatch' });
      const otherInvoiceId = uuidv4();
      await seedFinalizedInvoice(db, tenantId, clientId, otherInvoiceId, 15_000);
      await deliver('checkout.session.async_payment_failed', { ...session, metadata: { ...session.metadata, invoice_id: otherInvoiceId } });
      expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
      const failureId = uuidv4();
      const failure = { id: failureId, type: 'checkout.session.async_payment_failed', data: { object: session } };
      featureFlags.setOverride('alga-pay', false);
      // A transient provider read must leave this exact event retryable. The
      // intent may have no last_payment_error, so a Checkout retry alone
      // cannot substitute for the failed-session event.
      delete intent.last_payment_error;
      const lookup = vi.spyOn(StripePaymentProvider.prototype, 'getPaymentLinkStatus').mockResolvedValueOnce(null);
      try {
        expect(await deliverStripeWebhook(failure, 503)).toMatchObject({ processed: false });
        expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
        expect(await rows('payment_webhook_events').where({ external_event_id: failureId }).first())
          .toMatchObject({ processed: false });
      } finally {
        lookup.mockRestore();
      }
      expect(await deliverStripeWebhook(failure)).toMatchObject({ processed: true });
      expect(await localLink.clone().first()).toMatchObject({ status: 'expired', metadata: { payment_intent: intent.id } });
      featureFlags.setOverride('alga-pay', true);
      await deliver('checkout.session.async_payment_failed', session, failureId);
      await deliver('checkout.session.completed');
      await checkout.processWebhookEvent(provider.parseWebhookEvent(JSON.stringify(failed)));
      expect(await localLink.clone().first()).toMatchObject({ status: 'expired' });

      expect(await applyCreditToInvoice(clientId, invoiceId, 5_000)).toBeUndefined();
      expect(await getAlgaPayInvoiceEmailCollection(db, tenantId, invoiceId, 'reminder'))
        .toMatchObject({ reason: null, balanceDue: 10_000 });
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toHaveProperty('attemptId');
      const retry = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!retry) throw new Error('Expected replacement Checkout');
      if (rollback) {
        const pending = stripeCore.getCheckoutSession(retry.externalLinkId);
        stripeCore.failSession(pending.id);
        Object.assign(pending, { status: 'complete', payment_status: 'unpaid' });
        stripeCore.paymentIntents.get(pending.payment_intent!)!.status = 'processing';
        featureFlags.setOverride('alga-pay', false);
        await deliver('checkout.session.completed', pending);
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000))
          .toMatchObject({ actionError: expect.stringMatching(/direct payment/i) });
      }
      const settled = stripeCore.completeSession(retry.externalLinkId);
      const settledSession = stripeCore.getCheckoutSession(retry.externalLinkId);
      expect(settledSession.amount_total).toBe(10_000);
      if (rollback) {
        expect(await deliverStripeWebhook({
          id: uuidv4(), type: 'payment_intent.succeeded',
          data: { object: stripeCore.paymentIntents.get(settledSession.payment_intent!) },
        })).toMatchObject({ processed: true, paymentRecorded: true });
        expect(await rows('invoice_payment_links').where({ link_id: retry.paymentLinkId }).first())
          .toMatchObject({ status: 'completed', metadata: { payment_intent: settledSession.payment_intent } });
        const successId = uuidv4();
        expect(await deliver('checkout.session.async_payment_succeeded', settledSession, successId))
          .toMatchObject({ success: true, paymentRecorded: false });
        expect(await deliver('checkout.session.async_payment_succeeded', settledSession, successId))
          .toMatchObject({ success: true, paymentRecorded: false });
      } else {
        expect(await checkout.processWebhookEvent(provider.parseWebhookEvent(JSON.stringify(settled)))).toMatchObject({ success: true });
      }
      await deliver('checkout.session.async_payment_failed', settledSession);
      expect(await rows('invoice_payment_links').where({ link_id: retry.paymentLinkId }).first()).toMatchObject({
        status: 'completed', metadata: { payment_intent: settledSession.payment_intent },
      });
      const { hasPendingDirectCheckout } = await import('@alga-psa/billing/services/directCollectionState');
      const { listOutstandingInvoicePaymentLinks } = await import('@alga-psa/billing/services/accountingSync/invoiceTerminalStatusHandlers');
      expect(await hasPendingDirectCheckout(db, tenantId, invoiceId)).toBe(false);
      expect(await listOutstandingInvoicePaymentLinks(db, tenantId, invoiceId).first()).toBeUndefined();
      expect(await rows('invoice_payments').where({ invoice_id: invoiceId })).toHaveLength(1);
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each([false, true])('collects the 50 USD remainder after refunding a real Checkout (legacy missing intent=%s)', async (legacy) => {
    const { invoiceId, delegationId, rows } = await seedDirectCollectionInvoice(true);
    const { PaymentService } = await import('@ee/lib/payments');
    const { AutopayService } = await import('@ee/lib/payments/AutopayService');
    const { getAlgaPayInvoiceEmailCollection } = await import('@alga-psa/billing/services/algapay/hostedLinkResolver');
    const { hasPendingDirectCheckout } = await import('@alga-psa/billing/services/directCollectionState');
    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!link) throw new Error('Expected direct Checkout');
      const stored = rows('invoice_payment_links').where({ link_id: link.paymentLinkId });
      expect((await stored.clone().first()).metadata.payment_intent).toBeNull();
      expect(await deliverStripeWebhook(stripeCore.completeSession(link.externalLinkId)))
        .toMatchObject({ processed: true, paymentRecorded: true });
      const session = stripeCore.getCheckoutSession(link.externalLinkId);
      const intentId = session.payment_intent!;
      expect(await stored.clone().first()).toMatchObject({
        status: 'completed', metadata: { expire_state: 'confirmed', payment_intent: intentId },
      });
      if (legacy) {
        await stored.clone().update({ metadata: { expire_state: 'confirmed', payment_intent: null } });
        const ledgerPayment = rows('invoice_payments').where({ invoice_id: invoiceId, reference_number: intentId });
        await ledgerPayment.clone().update({ reference_number: 'pi_unrelated' });
        expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect((await stored.clone().first()).metadata.payment_intent).toBeNull();
        expect(await hasPendingDirectCheckout(db, tenantId, invoiceId)).toBe(true);
        await rows('invoice_payments').where({ invoice_id: invoiceId, reference_number: 'pi_unrelated' })
          .update({ reference_number: intentId, status: 'pending' });
        expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await hasPendingDirectCheckout(db, tenantId, invoiceId)).toBe(true);
        await ledgerPayment.clone().update({ status: 'completed' });
      }
      expect(await deliverStripeWebhook({
        id: uuidv4(), type: 'charge.refunded', data: { object: {
          metadata: session.metadata, amount_refunded: 5_000, currency: 'usd', payment_intent: intentId,
        } },
      })).toMatchObject({ processed: true, paymentRecorded: true });
      expect((await stored.clone().first()).metadata.payment_intent).toBe(intentId);
      expect(await rows('algapay_command_outbox').where({
        delegation_id: delegationId, operation: 'payment_request.amend', status: 'pending',
      }).first()).toMatchObject({ payload: { amount: 5_000 } });
      const autopay = await AutopayService.create(tenantId);
      expect(await autopay.prepareInvoiceAutopay(invoiceId)).toMatchObject({ status: 'skip' });
      await acknowledgeFixtureAmendment(delegationId, 5_000);
      expect(await getAlgaPayInvoiceEmailCollection(db, tenantId, invoiceId, 'reminder'))
        .toMatchObject({ reason: null, balanceDue: 5_000 });
      const attempt = await autopay.prepareInvoiceAutopay(invoiceId);
      expect(attempt).toHaveProperty('attemptId');
      expect(await rows('invoice_autopay_attempts').where({ invoice_id: invoiceId }).first())
        .toMatchObject({ amount: 5_000 });
      const remainder = await checkout.getOrCreatePaymentLink(invoiceId);
      expect(remainder?.externalLinkId).toBeTruthy();
      expect(stripeCore.getCheckoutSession(remainder!.externalLinkId)).toMatchObject({ amount_total: 5_000, status: 'open' });

      if (!('attemptId' in attempt)) throw new Error('Expected a direct debit for the verified remainder');
      const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
      const submitted = vi.fn();
      const charge = vi.spyOn(StripePaymentProvider.prototype, 'chargeSavedPaymentMethod').mockImplementationOnce(
        async (_request, verify) => {
          const amount = await verify!();
          if (amount === null) return null;
          submitted(amount);
          return { status: 'processing', paymentIntentId: 'pi_remainder_fixture' };
        },
      );
      try {
        expect(await autopay.executeAttempt(attempt.attemptId)).toMatchObject({ status: 'processing' });
        expect(submitted).toHaveBeenCalledExactlyOnceWith(5_000);
        expect(stripeCore.getCheckoutSession(remainder!.externalLinkId).status).toBe('expired');
      } finally {
        charge.mockRestore();
      }
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each([
    { rollback: false, transient: false },
    { rollback: true, transient: false },
    { rollback: false, transient: true },
    { rollback: true, transient: true },
  ])('holds an early Stripe refund and publishes only the net balance (%j)', async ({ rollback, transient }) => {
    const { invoiceId, delegationId, rows } = await seedDirectCollectionInvoice(true);
    const { PaymentService } = await import('@ee/lib/payments');
    const { getAlgaPayInvoiceEmailCollection } = await import('@alga-psa/billing/services/algapay/hostedLinkResolver');
    const { resolveInvoiceCollectionOwner } = await import('@alga-psa/billing/services/invoiceCollectionOwner');
    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!link) throw new Error('Expected an open Stripe Checkout');
      const settlement = stripeCore.completeSession(link.externalLinkId);
      const session = stripeCore.getCheckoutSession(link.externalLinkId);
      const intentId = session.payment_intent!;
      const chargeRefund = (amount: number, currency: string, id = uuidv4(), paymentIntent = intentId) => ({
        id, type: 'charge.refunded', data: { object: {
          metadata: { tenant_id: tenantId, invoice_id: invoiceId }, amount_refunded: amount,
          currency, payment_intent: paymentIntent,
        } },
      });
      const refund = chargeRefund(5_000, 'usd');
      const payments = () => rows('invoice_payments').where({ invoice_id: invoiceId });
      const outbox = () => rows('algapay_command_outbox').where({ delegation_id: delegationId });
      const heldEvent = () => rows('payment_webhook_events').where({ external_event_id: refund.id }).first();

      if (transient) {
        const postingSeam = PaymentService.prototype as unknown as { postStripeRefund: () => Promise<unknown> };
        const posting = vi.spyOn(postingSeam, 'postStripeRefund')
          .mockRejectedValueOnce(new Error('Transient refund posting failure'));
        try {
          expect(await deliverStripeWebhook(refund, 503)).toMatchObject({ processed: false });
          expect(posting).toHaveBeenCalledOnce();
        } finally {
          posting.mockRestore();
        }
      } else {
        expect(await deliverStripeWebhook(refund)).toMatchObject({ processed: false });
      }
      expect(await payments()).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
      expect(await heldEvent()).toMatchObject({
        processed: false, processing_error: 'stripe_refund_reconciliation_required',
      });
      expect(await getAlgaPayInvoiceEmailCollection(db, tenantId, invoiceId, 'reminder'))
        .toMatchObject({ balanceDue: 15_000, reason: 'reconciliation_required' });
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      expect(await resolveInvoiceCollectionOwner({
        tenantId, invoiceId, purpose: 'autopay', knex: db, failClosedOnDirectLookupError: true,
      })).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });

      if (rollback) featureFlags.setOverride('alga-pay', false);
      expect(await deliverStripeWebhook(settlement)).toMatchObject({ processed: true, paymentRecorded: true });
      expect((await payments()).map((row) => Number(row.amount)).sort((a, b) => a - b)).toEqual([-5_000, 15_000]);
      expect(await heldEvent()).toMatchObject({ processed: true, processing_error: null });
      const commands = await outbox();
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ operation: 'payment_request.amend', payload: { amount: 5_000 } });
      expect(Number((await rows('algapay_invoice_delegations').where({ delegation_id: delegationId }).first()).pending_amount_minor))
        .toBe(5_000);
      expect(await deliverStripeWebhook(refund)).toMatchObject({ processed: true, paymentRecorded: false });
      expect(await deliverStripeWebhook(settlement)).toMatchObject({ processed: true, paymentRecorded: false });
      expect(await payments()).toHaveLength(2);
      expect(await outbox()).toHaveLength(1);

      if (rollback) {
        // The guard admitted the first refund before rollback. Every later
        // snapshot for that same payment remains cumulative.
        const later = chargeRefund(7_000, 'usd');
        expect(await deliverStripeWebhook(later)).toMatchObject({ processed: true, paymentRecorded: true });
        expect(await deliverStripeWebhook(chargeRefund(6_000, 'usd')))
          .toMatchObject({ processed: true, paymentRecorded: false });
        expect(await deliverStripeWebhook(later)).toMatchObject({ processed: true, paymentRecorded: false });
        expect((await payments()).map((row) => Number(row.amount)).sort((a, b) => a - b))
          .toEqual([-5_000, -2_000, 15_000]);
        expect(await outbox().where({ status: 'pending' })).toEqual([
          expect.objectContaining({ operation: 'payment_request.amend', payload: expect.objectContaining({ amount: 7_000 }) }),
        ]);
        expect(await getAlgaPayInvoiceEmailCollection(db, tenantId, invoiceId, 'reminder'))
          .toMatchObject({ balanceDue: 7_000 });

        // A held snapshot for the first payment also must not change the
        // flag-off posting policy for a different payment on this invoice.
        expect(await deliverStripeWebhook(chargeRefund(8_000, 'eur'))).toMatchObject({ processed: false });
        const otherIntent = 'pi_legacy_on_same_invoice';
        expect(await deliverStripeWebhook({
          id: uuidv4(), type: 'payment_intent.succeeded', data: { object: {
            id: otherIntent, amount: 1_000, currency: 'usd', metadata: { tenant_id: tenantId, invoice_id: invoiceId },
          } },
        })).toMatchObject({ processed: true, paymentRecorded: true });
        const legacy = chargeRefund(500, 'usd', uuidv4(), otherIntent);
        expect(await deliverStripeWebhook(legacy)).toMatchObject({ processed: true, paymentRecorded: true });
        const legacyRefund = await payments().where({ reference_number: otherIntent, payment_method: 'stripe_refund' }).first();
        expect(Number(legacyRefund.amount)).toBe(-500);
        expect(legacyRefund.metadata).toMatchObject({ stripe_event_id: legacy.id, collection_guarded: false });
        return;
      }

      // Both mismatches must stay held even after an original payment exists.
      for (const invalid of [chargeRefund(6_000, 'eur'), chargeRefund(16_000, 'usd')]) {
        expect(await deliverStripeWebhook(invalid)).toMatchObject({ processed: false });
        expect(await rows('payment_webhook_events').where({ external_event_id: invalid.id }).first())
          .toMatchObject({ processed: false, processing_error: 'stripe_refund_reconciliation_required' });
      }
      expect(await payments()).toHaveLength(2);
      expect(await outbox()).toHaveLength(1);
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  it.each([[true, false], [true, true], [false, true]])(
    'posts Stripe refunds under the flag-on=%s policy (fully credited=%s)', async (enabled, fullyCredited) => {
    const { invoiceId, delegationId, rows } = await seedDirectCollectionInvoice(true);
    const { PaymentService } = await import('@ee/lib/payments');
    featureFlags.setOverride('alga-pay', true);
    try {
      const checkout = await PaymentService.create(tenantId);
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!link) throw new Error('Expected prior Checkout');
      const cash = fullyCredited ? 5_000 : 15_000;
      await rows('invoice_payments').insert({
        tenant: tenantId, invoice_id: invoiceId, amount: cash, payment_method: 'stripe',
        reference_number: 'pi_refund_fixture', status: 'completed', metadata: { currency: 'USD' },
      });
      await rows('invoices').where({ invoice_id: invoiceId })
        .update({ status: 'paid', credit_applied: fullyCredited ? 15_000 : 0 });

      const refund = (amount: number, id = uuidv4()) => deliverStripeWebhook({
        id, type: 'charge.refunded', data: { object: {
          metadata: { tenant_id: tenantId, invoice_id: invoiceId }, amount_refunded: amount,
          currency: 'usd', payment_intent: 'pi_refund_fixture',
        } },
      });
      featureFlags.setOverride('alga-pay', enabled);
      if (enabled) await expect(refund(2_000)).resolves.toMatchObject({ processed: true, paymentRecorded: true });
      const refundId = uuidv4();
      await expect(refund(5_000, refundId)).resolves.toMatchObject({ processed: true, paymentRecorded: true });
      await expect(refund(5_000, refundId)).resolves.toMatchObject({ processed: true, paymentRecorded: false });
      if (enabled) await expect(refund(4_000)).resolves.toMatchObject({ processed: true, paymentRecorded: false });
      const ledger = await rows('invoice_payments').where({ invoice_id: invoiceId });
      expect(ledger.map((row) => Number(row.amount)).sort((a, b) => a - b))
        .toEqual(enabled ? [-3_000, -2_000, cash] : [-5_000, cash]);
      expect(await rows('invoices').where({ invoice_id: invoiceId }).first())
        .toMatchObject({ status: enabled ? (fullyCredited ? 'paid' : 'partially_applied') : 'sent' });
      const delegation = rows('algapay_invoice_delegations').where({ delegation_id: delegationId });
      if (!enabled) {
        expect(await delegation.clone().first()).toMatchObject({ revision: 1, pending_amount_minor: null });
        expect(stripeCore.getCheckoutSession(link.externalLinkId).status).toBe('open');
        return;
      }
      const updated = await delegation.clone().first();
      expect(Number(updated.pending_amount_minor)).toBe(fullyCredited ? 0 : 5_000);
      expect(updated).toMatchObject({
        hosted_url: null,
        coordination_state: { pending_local_change_version: 2, last_local_mutation_kind: 'refund' },
      });
      expect(stripeCore.getCheckoutSession(link.externalLinkId).status).toBe('expired');
      expect(await checkout.getOrCreatePaymentLink(invoiceId)).toBeNull();
      if (!fullyCredited) {
        await acknowledgeFixtureAmendment(delegationId, 5_000);
        const refreshed = await checkout.getOrCreatePaymentLink(invoiceId);
        expect(refreshed?.externalLinkId).toBeTruthy();
        expect(stripeCore.getCheckoutSession(refreshed!.externalLinkId)).toMatchObject({ amount_total: 5_000, status: 'open' });
      }
    } finally {
      featureFlags.clearOverride('alga-pay');
    }
  }, HOOK_TIMEOUT);

  describe('terminal-status invalidation and provider-expiration failures', () => {
    it.each([true, false])('uses the current direct checkout balance with AlgaPay enabled=%s', async (enabled) => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `current-balance-${clientId}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 15_000);
      await upsertProviderConfig(db, tenantId);

      featureFlags.setOverride('alga-pay', enabled);
      try {
        const { PaymentService } = await import('@ee/lib/payments');
        const service = await PaymentService.create(tenantId);
        const original = await service.getOrCreatePaymentLink(invoiceId);
        expect(original?.url).toBeTruthy();
        expect((await emulatorState('checkout-sessions'))[0]).toMatchObject({ amount_total: 15_000 });

        // Read after the credit commits and before the session retirement callback.
        await tenantTable(db, tenantId, 'invoices').where({ invoice_id: invoiceId }).update({ credit_applied: 5_000 });
        const cached = await service.getActivePaymentLink(invoiceId);
        expect(cached?.url ?? null).toBe(enabled ? null : original!.url);

        const replacement = await service.getOrCreatePaymentLink(invoiceId);
        expect(replacement?.url).toBeTruthy();
        expect(replacement?.url).not.toBe(original?.url);
        expect((await service.getActivePaymentLink(invoiceId))?.url).toBe(replacement?.url);
        expect(await emulatorState('checkout-sessions')).toEqual(expect.arrayContaining([
          expect.objectContaining({ amount_total: 15_000, status: 'expired' }),
          expect.objectContaining({ amount_total: 10_000, status: 'open' }),
        ]));
      } finally {
        featureFlags.clearOverride('alga-pay');
      }
    }, HOOK_TIMEOUT);

    it('retires the exact Stripe session when credit commits during checkout creation', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `racing-credit-${clientId}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 15_000);
      await upsertProviderConfig(db, tenantId);
      const { PaymentService } = await import('@ee/lib/payments');
      const { StripePaymentProvider } = await import('@ee/lib/payments/StripePaymentProvider');
      const createLink = StripePaymentProvider.prototype.createPaymentLink;
      const race = vi.spyOn(StripePaymentProvider.prototype, 'createPaymentLink').mockImplementationOnce(async function (
        this: InstanceType<typeof StripePaymentProvider>, request,
      ) {
        const result = await createLink.call(this, request);
        await tenantTable(db, tenantId, 'invoices').where({ invoice_id: invoiceId }).update({ credit_applied: 5_000 });
        return result;
      });
      featureFlags.setOverride('alga-pay', true);
      try {
        const service = await PaymentService.create(tenantId);
        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        const session = (await emulatorState('checkout-sessions'))[0];
        expect(session).toMatchObject({ amount_total: 15_000, status: 'expired' });
        expect(await tenantTable(db, tenantId, 'invoice_payment_links')
          .where({ invoice_id: invoiceId, external_link_id: session.id }).first()).toMatchObject({ status: 'expired' });
      } finally {
        race.mockRestore();
        featureFlags.clearOverride('alga-pay');
      }
    }, HOOK_TIMEOUT);

    it('retires an active Checkout session before the already-paid return when the invoice is paid outside the webhook path', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `paid-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // The invoice becomes fully paid outside the Stripe webhook path (a
      // manually recorded payment), leaving the Checkout session active.
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 32000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ status: 'paid', updated_at: db.fn.now() });

      const { PaymentService } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      const result = await service.getOrCreatePaymentLink(invoiceId);
      expect(result).toBeNull();

      // The provider session was expired and no replacement was created.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      // The tenant-scoped DB row is expired with the actual reason recorded,
      // not mislabeled as a stale-balance replacement.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'paid',
      });
    }, HOOK_TIMEOUT);

    it('retires an active Checkout session before the already-cancelled return', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `cancelled-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // The invoice is cancelled outside the Stripe webhook path while the
      // Checkout session is still active.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ status: 'cancelled', updated_at: db.fn.now() });

      const { PaymentService } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      const result = await service.getOrCreatePaymentLink(invoiceId);
      expect(result).toBeNull();

      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'cancelled',
      });
    }, HOOK_TIMEOUT);

    it('surfaces a safe portal failure and creates no replacement session when provider expiration fails on the stale-balance path', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `expire-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.status).toBe('open');

      // The current payable amount drops below the stored link amount (credit
      // + prior payment) while the session is still active, then provider
      // expiration fails. The SDK retries 5xx responses, so arm the fault
      // across enough attempts that every retry fails.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.expire',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);

      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      loggerError.mockClear();
      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('payment_link_creation_failed');
      expect(result.error?.retryable).toBe(true);
      expect(result.error?.message).toBe('We could not start the payment. Please try again.');

      // No replacement session was created; the provider session survives the
      // failed expiration (still open at the provider).
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('open');

      // DB-status-first ordering: the row is blocked (`expire_pending`) even
      // though the provider call failed, so it can never be reused — and it
      // stays discoverable so a later attempt retries provider expiration
      // first instead of creating a replacement.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expire_pending');
      expect(links[0].metadata).toMatchObject({
        stale_balance: true,
        current_balance: 24000,
      });

      // The provider cause is retained server-side at the service boundary.
      const expireCall = loggerError.mock.calls.find((call) =>
        String(call[0]).includes('Failed to expire provider payment link')
      );
      expect(expireCall).toBeDefined();
      const errorField = (expireCall![1] as { error?: unknown }).error;
      expect(String((errorField as Error | undefined)?.message ?? errorField)).toContain('Simulated Stripe outage');

      // The payment-action boundary rethrew the provider failure as a typed
      // PaymentLinkError whose native cause is the original provider error.
      const portalCall = loggerError.mock.calls.find((call) =>
        String(call[0]).includes('[ClientPayment] Failed to get payment link')
      );
      expect(portalCall).toBeDefined();
      const thrown = (portalCall![1] as { error?: unknown }).error;
      expect(thrown).toBeInstanceOf(PaymentLinkError);
      const causeMessage =
        ((thrown as PaymentLinkError).cause as Error | undefined)?.message ??
        String((thrown as PaymentLinkError).cause);
      expect(causeMessage).toContain('Simulated Stripe outage');
    }, HOOK_TIMEOUT);

    it('falls back at click time with the cause logged and no replacement session when provider expiration fails', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `email-expire-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.status).toBe('open');

      // Drop the payable balance below the stored link amount and make the
      // provider expiration of the stale session fail on the second send.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.expire',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      loggerError.mockClear();
      const second = await sendInvoiceEmailAction([invoiceId], '');
      expect(second.successCount).toBe(1);
      const secondClick = await clickEmailedPayLink(1);

      // The second email still sends (durable link + portal CTA, never a
      // session URL); the click degrades to the portal fallback.
      expect(capturedEmails).toHaveLength(2);
      const html = String(capturedEmails[capturedEmails.length - 1].message.html);
      expect(html).toContain('client-portal/billing');
      expect(html).toContain(invoiceId);
      expect(html).not.toContain('/checkout/sessions/');
      expect(secondClick).toMatchObject({ kind: 'fallback', reason: 'unavailable' });

      // No replacement session was created; the stale one stays open at the
      // provider because the expiration failed.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('open');

      // The DB row was blocked first (`expire_pending`, never reusable) and the
      // provider cause is retained in the server log. The row stays discoverable
      // so a later attempt retries provider expiration before creating anything.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expire_pending');

      const expireCall = loggerError.mock.calls.find((call) =>
        String(call[0]).includes('Failed to expire provider payment link')
      );
      expect(expireCall).toBeDefined();
      const errorField = (expireCall![1] as { error?: unknown }).error;
      expect(String((errorField as Error | undefined)?.message ?? errorField)).toContain('Simulated Stripe outage');
    }, HOOK_TIMEOUT);

    it('retires the live Checkout session through the real portal action when the invoice is already paid', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `portal-paid-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      // Create the live Checkout session through the real email path.
      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // The invoice is fully paid outside the Stripe webhook path while the
      // Checkout session is still live.
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 32000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ status: 'paid', updated_at: db.fn.now() });

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);
      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      // The actual portal action drives the cleanup: it still returns the
      // stable already_paid outcome AND expires the provider session.
      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('already_paid');
      expect(result.error?.message).toBe('This invoice has already been paid');
      expect(result.error?.retryable).toBe(false);

      // The live provider session was expired and no replacement was created.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      // The tenant-scoped DB row reached the provider-confirmed terminal state.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'paid',
      });
    }, HOOK_TIMEOUT);

    it('retires the live Checkout session through the real portal action when the invoice is cancelled', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `portal-cancel-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // Cancel the invoice while the Checkout session is still live.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ status: 'cancelled', updated_at: db.fn.now() });

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);
      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const result = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('invoice_cancelled');
      expect(result.error?.message).toBe('Invoice is cancelled');

      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'cancelled',
      });
    }, HOOK_TIMEOUT);

    it('keeps the paid-invoice email link-free and retires the session through the real email path', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `email-paid-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);
      expect(capturedEmails).toHaveLength(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // Pay the invoice outside the webhook path, then send its email again
      // through the real direct-send action.
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 32000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ status: 'paid', updated_at: db.fn.now() });

      const second = await sendInvoiceEmailAction([invoiceId], '');
      expect(second.successCount).toBe(1);

      // The email still sends (delivery must not regress) but carries no
      // payment/checkout CTA for a paid invoice.
      expect(capturedEmails).toHaveLength(2);
      const html = String(capturedEmails[1].message.html);
      expect(html).not.toContain('/checkout/sessions/');
      expect(html).not.toContain(stripeBase);

      // The live provider session was retired through the email path.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'paid',
      });
    }, HOOK_TIMEOUT);

    it('retries provider expiration on the next attempt instead of creating a replacement while the old session is open', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `retry-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.status).toBe('open');

      // The payable balance drops below the stored link amount (credit + prior
      // payment) while the session is still live, and provider expiration fails.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.expire',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);
      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });

      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );

      // Attempt 1: provider expiration fails; NO replacement session may be
      // created while the old one is still open at the provider.
      const firstAttempt = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(firstAttempt.success).toBe(false);
      expect(firstAttempt.error?.code).toBe('payment_link_creation_failed');

      let sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('open');

      let links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      // The durable retry handle: blocked from reuse, but still discoverable.
      expect(links[0].status).toBe('expire_pending');

      // Clear the fault; the next attempt must retry the provider expiration
      // first and only then create a replacement.
      await controlPost('faults/operation-fault/disarm', {});

      const secondAttempt = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(secondAttempt.success).toBe(true);
      expect(secondAttempt.data?.paymentUrl).toBeTruthy();

      sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(2);
      const expiredSession = sessions.find((s: any) => s.id === originalSession.id);
      const replacementSession = sessions.find((s: any) => s.id !== originalSession.id);
      expect(expiredSession?.status).toBe('expired');
      expect(replacementSession?.status).toBe('open');
      expect(replacementSession?.amount_total).toBe(24000);
      expect(secondAttempt.data?.paymentUrl).toBe(replacementSession?.url);

      links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(2);
      const staleLink = links.find((l) => l.external_link_id === originalSession.id);
      const replacementLink = links.find((l) => l.external_link_id === replacementSession?.id);
      expect(staleLink?.status).toBe('expired');
      expect(staleLink?.metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 24000,
      });
      expect(replacementLink?.status).toBe('active');
      expect(Number(replacementLink?.amount)).toBe(24000);
    }, HOOK_TIMEOUT);

    it('retries provider expiration on a later email send instead of creating a replacement while the old session is open', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `email-retry-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.status).toBe('open');

      // The payable balance drops below the stored link amount (credit + prior
      // payment) while the session is still live, and provider expiration fails
      // on the next email send.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.expire',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      const second = await sendInvoiceEmailAction([invoiceId], '');
      expect(second.successCount).toBe(1);
      const blockedClick = await clickEmailedPayLink(1);

      // Still blocked: no replacement session, the stale one stays open at the
      // provider, the row is `expire_pending`, and the click falls back to the portal.
      let sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('open');

      let links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expire_pending');

      expect(capturedEmails).toHaveLength(2);
      const blockedHtml = String(capturedEmails[1].message.html);
      expect(blockedHtml).not.toContain('/checkout/sessions/');
      expect(blockedHtml).toContain('client-portal/billing');
      expect(blockedClick).toMatchObject({ kind: 'fallback', reason: 'unavailable' });

      // Clear the fault; the next send must retry the provider expiration first
      // and only then create a replacement whose URL the click redirects to.
      await controlPost('faults/operation-fault/disarm', {});

      const third = await sendInvoiceEmailAction([invoiceId], '');
      expect(third.successCount).toBe(1);
      const thirdClick = await clickEmailedPayLink(2);

      sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(2);
      const expiredSession = sessions.find((s: any) => s.id === originalSession.id);
      const replacementSession = sessions.find((s: any) => s.id !== originalSession.id);
      expect(expiredSession?.status).toBe('expired');
      expect(replacementSession?.status).toBe('open');
      expect(replacementSession?.amount_total).toBe(24000);

      links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(2);
      const staleLink = links.find((l) => l.external_link_id === originalSession.id);
      const replacementLink = links.find((l) => l.external_link_id === replacementSession?.id);
      expect(staleLink?.status).toBe('expired');
      expect(staleLink?.metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 24000,
      });
      expect(replacementLink?.status).toBe('active');
      expect(Number(replacementLink?.amount)).toBe(24000);

      // The click on the third email redirects to the replacement session, never the stale one.
      const thirdHtml = String(capturedEmails[2].message.html);
      expect(thirdHtml).not.toContain(originalSession.url);
      expect(thirdClick).toEqual({ kind: 'redirect', url: replacementSession?.url });
    }, HOOK_TIMEOUT);

    it('expires only the non-settled link when a webhook transition pays the invoice', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `transition-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [settlingSession] = await emulatorState('checkout-sessions');
      expect(settlingSession.status).toBe('open');

      // A second, older email carried an older link whose session is still
      // live. Reproduce it by creating a stale session directly at the
      // emulator and registering its DB link row.
      const staleSessionResponse = await fetch(`${stripeBase}/v1/checkout/sessions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Bearer sk_test_algasim',
        },
        body: new URLSearchParams({
          mode: 'payment',
          customer: String(settlingSession.customer),
          'line_items[0][price_data][currency]': 'usd',
          'line_items[0][price_data][unit_amount]': '32000',
          'line_items[0][price_data][product_data][name]': 'Invoice stale',
          'line_items[0][quantity]': '1',
          success_url: `http://localhost:3000/client-portal/billing/invoices/${invoiceId}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `http://localhost:3000/client-portal/billing?tab=invoices&invoiceId=${invoiceId}`,
          'metadata[invoice_id]': invoiceId,
          'metadata[tenant_id]': tenantId,
          'metadata[client_id]': clientId,
        }),
      });
      expect(staleSessionResponse.ok, await staleSessionResponse.clone().text()).toBe(true);
      const staleSession = await staleSessionResponse.json();
      expect(staleSession.status).toBe('open');

      const staleLinkId = uuidv4();
      await tenantTable(db, tenantId, 'invoice_payment_links').insert({
        link_id: staleLinkId,
        tenant: tenantId,
        invoice_id: invoiceId,
        provider_type: 'stripe',
        external_link_id: staleSession.id,
        url: staleSession.url,
        amount: 32000,
        currency: 'USD',
        status: 'active',
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        metadata: JSON.stringify({
          stripe_customer_id: settlingSession.customer,
          payment_intent: staleSession.payment_intent,
        }),
        created_at: db.fn.now(),
      });

      // The settling session completes at the provider (the browser-facing Pay
      // flow in the Playwright spec does the same), then its checkout.session
      // .completed event is processed through the real webhook-processing path.
      // The settling link is excluded by its Checkout Session id and left for
      // the completion handler, while the stale link is retired by the
      // terminal-status transition.
      await controlPost('actions/complete-session', { sessionId: settlingSession.id });
      const [completedSettlingSession] = await emulatorState('checkout-sessions');
      expect(completedSettlingSession.payment_intent).toMatch(/^pi_/);

      const { PaymentService } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      const webhookResult = await service.processWebhookEvent({
        eventId: `evt_settle_${uuidv4().slice(0, 8)}`,
        eventType: 'checkout.session.completed',
        provider: 'stripe',
        payload: {
          id: `evt_settle_${uuidv4().slice(0, 8)}`,
          type: 'checkout.session.completed',
          data: { object: { id: completedSettlingSession.id } },
        },
        invoiceId,
        amount: 32000,
        currency: 'USD',
        status: 'succeeded',
        paymentIntentId: completedSettlingSession.payment_intent,
        customerId: completedSettlingSession.customer,
        externalLinkId: completedSettlingSession.id,
      });
      expect(webhookResult.success).toBe(true);
      expect(webhookResult.paymentRecorded).toBe(true);

      const invoice = await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .first();
      expect(invoice.status).toBe('paid');

      // The settling session is untouched (its closure is the webhook's own
      // confirmation) while the stale session was expired at the provider.
      const sessions = await emulatorState('checkout-sessions');
      const settling = sessions.find((s: any) => s.id === settlingSession.id);
      const stale = sessions.find((s: any) => s.id === staleSession.id);
      expect(settling?.status).toBe('complete');
      expect(stale?.status).toBe('expired');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      const settlingLink = links.find((l) => l.external_link_id === settlingSession.id);
      const staleLink = links.find((l) => l.external_link_id === staleSession.id);
      expect(settlingLink?.status).toBe('completed');
      expect(staleLink?.status).toBe('expired');
      expect(staleLink?.metadata).toMatchObject({
        invoice_not_payable: true,
        invoice_status: 'paid',
      });
    }, HOOK_TIMEOUT);

    it.each([45_000, 15_000])('holds recovered Checkout reminders before a %s-cent Stripe settlement posts', async (amount) => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      const connectionId = uuidv4();
      const mappingId = uuidv4();
      const billingEmail = `recovered-checkout-${clientId}@acme.test`;
      await seedClientWithBillingContact(db, tenantId, clientId, billingEmail);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 50_000);
      await tenantTable(db, tenantId, 'invoices').where({ invoice_id: invoiceId }).update({ credit_applied: 5_000 });
      await upsertProviderConfig(db, tenantId);
      await tenantTable(db, tenantId, 'algapay_connections').insert({
        tenant: tenantId, connection_id: connectionId, installation_ref: 'checkout-test', tenant_ref: tenantId,
      });
      await tenantTable(db, tenantId, 'algapay_merchant_mappings').insert({
        tenant: tenantId, connection_id: connectionId, mapping_id: mappingId, merchant_ref: 'checkout-test', provider: 'stripe',
      });
      await tenantTable(db, tenantId, 'algapay_invoice_delegations').insert({
        tenant: tenantId, connection_id: connectionId, mapping_id: mappingId, invoice_id: invoiceId,
        merchant_ref: 'checkout-test', provider: 'stripe', state: 'withdrawn',
        coordination_state: { initial_credit_resolved: true, initial_credit_released_to_direct: true },
      });

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { featureFlags } = await import('@alga-psa/core/server');
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const { getInvoicePaymentLinkAction } = await import('@alga-psa/billing/actions/invoicePaymentLinkActions');
      const { getInvoiceEmailLinkContext } = await import('@alga-psa/billing/actions/invoiceEmailLinkContext');
      const { PaymentService, createStripePaymentProvider } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      // The partial case represents an earlier session for a smaller amount.
      const link = amount === 45_000 ? await service.getOrCreatePaymentLink(invoiceId)
        : await createStripePaymentProvider(tenantId).createPaymentLink({
          invoiceId, amount, currency: 'USD', description: 'Partial invoice payment',
          clientId, clientEmail: billingEmail, clientName: 'Acme',
          metadata: {}, successUrl: 'http://localhost:3000/paid',
        });
      expect(link?.externalLinkId).toMatch(/^cs_/);
      const [session] = await emulatorState('checkout-sessions');
      expect(session).toMatchObject({ id: link?.externalLinkId, amount_total: amount, status: 'open' });
      const invoiceQuery = tenantTable<InvoiceLinkEligibilityFields>(db, tenantId, 'invoices').where({ invoice_id: invoiceId });
      const linkQuery = tenantTable(db, tenantId, 'invoice_payment_links').where({ invoice_id: invoiceId });
      const expectSuppression = async () => {
        expect(await sendInvoiceEmailAction([invoiceId])).toMatchObject({
          results: [{ success: false, reason: 'stripe-checkout-pending' }],
        });
        const invoice = await invoiceQuery.clone().first();
        if (!invoice) throw new Error('Expected recovered invoice');
        const context = await getInvoiceEmailLinkContext(tenantId, invoice, { knex: db });
        expect(context).toMatchObject({ paymentPending: true });
        expect(context.paymentUrl).toBeUndefined();
        expect(await getInvoicePaymentLinkAction(invoiceId)).toMatchObject({ reason: 'stripe-checkout-pending' });
        expect(capturedEmails).toHaveLength(0);
      };

      featureFlags.setOverride('alga-pay', true);
      try {
        await linkQuery.clone().update({ status: 'expire_pending' });
        await expectSuppression();
        featureFlags.setOverride('alga-pay', false);
        await expectSuppression();
        await controlPost('actions/complete-session', { sessionId: session.id });
        const [completed] = await emulatorState('checkout-sessions');

        expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
        expect(await emulatorState('checkout-sessions')).toHaveLength(1);
        const row = await tenantTable(db, tenantId, 'invoice_payment_links')
          .where({ invoice_id: invoiceId }).first();
        expect(row).toMatchObject({ status: 'completed', metadata: {
          expire_state: 'confirmed', payment_intent: completed.payment_intent,
        } });
        expect(await tenantTable(db, tenantId, 'invoice_payments').where({ invoice_id: invoiceId })).toHaveLength(0);
        await expectSuppression();
        featureFlags.setOverride('alga-pay', true);
        await expectSuppression();
        featureFlags.setOverride('alga-pay', false);
        expect(await service.processWebhookEvent({
          eventId: `evt_recovered_checkout_${invoiceId}`, eventType: 'checkout.session.completed',
          provider: 'stripe', status: 'succeeded', payload: {}, invoiceId,
          amount, currency: 'USD', paymentIntentId: completed.payment_intent, externalLinkId: session.id,
        })).toMatchObject({ success: true, paymentRecorded: true });
        expect(await sendInvoiceEmailAction([invoiceId])).toMatchObject({ successCount: 1 });
        expect(capturedEmails).toHaveLength(1);
        if (amount === 45_000) {
          expect(extractPayLinkToken(0)).toBeNull();
          expect(await getInvoicePaymentLinkAction(invoiceId)).toMatchObject({ reason: 'invoice-paid' });
          expect(await service.getOrCreatePaymentLink(invoiceId)).toBeNull();
          expect(await emulatorState('checkout-sessions')).toHaveLength(1);
        } else {
          expect(capturedEmails[0].message.html).toContain('$300.00');
          expect(capturedEmails[0].message.html).not.toContain('$450.00');
          await clickEmailedPayLink(0);
          expect(await emulatorState('checkout-sessions')).toContainEqual(expect.objectContaining({
            amount_total: 30_000, status: 'open',
          }));
        }
      } finally {
        featureFlags.clearOverride('alga-pay');
      }
    }, HOOK_TIMEOUT);

    it('finalizes the webhook-settled link as completed even when its stored payment_intent is null (real Stripe defers PaymentIntent creation)', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `settle-null-pi-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // The emulator mirrors Stripe apiVersion 2024-12-18.acacia: an open
      // Checkout Session carries no PaymentIntent until confirmation, so the
      // link row stores none either. The settling-session exclusion must not
      // rely on metadata.payment_intent.
      expect(session.payment_intent).toBeNull();
      const linkBefore = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId })
        .first();
      expect(linkBefore?.metadata?.payment_intent).toBeFalsy();

      // The session completes at the provider, then its checkout.session
      // .completed event settles the invoice through the real webhook path.
      await controlPost('actions/complete-session', { sessionId: session.id });
      const [completedSession] = await emulatorState('checkout-sessions');
      expect(completedSession.payment_intent).toMatch(/^pi_/);

      const { PaymentService } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      const webhookResult = await service.processWebhookEvent({
        eventId: `evt_settle_${uuidv4().slice(0, 8)}`,
        eventType: 'checkout.session.completed',
        provider: 'stripe',
        payload: {
          id: `evt_settle_${uuidv4().slice(0, 8)}`,
          type: 'checkout.session.completed',
          data: { object: { id: completedSession.id } },
        },
        invoiceId,
        amount: 32000,
        currency: 'USD',
        status: 'succeeded',
        paymentIntentId: completedSession.payment_intent,
        customerId: completedSession.customer,
        externalLinkId: completedSession.id,
      });
      expect(webhookResult.success).toBe(true);
      expect(webhookResult.paymentRecorded).toBe(true);

      const invoice = await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .first();
      expect(invoice.status).toBe('paid');

      // The settling link is never mislabeled: it ends 'completed' with a
      // completion timestamp and no invoice_not_payable metadata (which would
      // have been the fate of a missed exclusion).
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('completed');
      expect(links[0].completed_at).toBeTruthy();
      expect(links[0].metadata).not.toMatchObject({ invoice_not_payable: true });
      expect(links[0].metadata).not.toMatchObject({ stale_balance: true });

      // The provider session is untouched by the terminal-status cleanup.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('complete');
    }, HOOK_TIMEOUT);

    it('retires an active Checkout session immediately when a partial payment reduces the balance', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `partial-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');
      expect(session.amount_total).toBe(32000);

      // A partial payment lands through the shared external-payment landing.
      // It must reconcile the now-stale full-balance session immediately, with
      // no further Pay Now / email demand.
      const { recordExternalPayment } = await import('@alga-psa/billing/services');
      const result = await recordExternalPayment(db, tenantId, {
        invoiceId,
        amount: 10000,
        provider: 'manual',
        referenceNumber: 'ref-partial-1',
        currency: 'USD',
      });
      expect(result.success).toBe(true);
      expect(result.newStatus).toBe('partially_applied');

      // The stale full-balance session was expired at the provider.
      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 22000,
      });
    }, HOOK_TIMEOUT);

    it('retries a previously failed provider expiration when a paid invoice is revisited', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `paid-retry-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      // Provider expiration fails while the invoice settles to paid, so the
      // terminal cleanup leaves the link blocked (`expire_pending`) and the
      // provider session open.
      await controlPost('faults/operation-fault/arm', {
        operation: 'checkout.sessions.expire',
        status: 500,
        code: 'api_error',
        message: 'Simulated Stripe outage',
        remaining: 5,
      });

      const { recordExternalPayment } = await import('@alga-psa/billing/services');
      const settled = await recordExternalPayment(db, tenantId, {
        invoiceId,
        amount: 32000,
        provider: 'manual',
        referenceNumber: 'ref-paid-retry-1',
        currency: 'USD',
      });
      expect(settled.success).toBe(true);
      expect(settled.newStatus).toBe('paid');

      let links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expire_pending');

      let sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('open');

      // Clear the fault; a paid-invoice caller (no link creation) must retry
      // the pending expiration instead of leaving the session chargeable.
      await controlPost('faults/operation-fault/disarm', {});

      const contact = await tenantTable(db, tenantId, 'contacts')
        .where({ client_id: clientId })
        .first();
      const contactId = String(contact?.contact_name_id);
      setActiveActor({
        user_id: PORTAL_OWNER_USER_ID,
        user_type: 'client',
        tenant: tenantId,
        contact_id: contactId,
        roles: [],
      });
      const { getClientPortalInvoicePaymentLink } = await import(
        '@alga-psa/client-portal/actions/clientPaymentActions'
      );
      const portal = await getClientPortalInvoicePaymentLink(invoiceId);
      expect(portal.success).toBe(false);
      expect(portal.error?.code).toBe('already_paid');

      links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');

      sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].status).toBe('expired');
    }, HOOK_TIMEOUT);

    it('a delayed old-session expiration webhook never expires the newer replacement link', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `delayed-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const first = await sendInvoiceEmailAction([invoiceId], '');
      expect(first.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [originalSession] = await emulatorState('checkout-sessions');
      expect(originalSession.status).toBe('open');

      // The payable balance drops below the stored link amount, so the next
      // send expires the original session and issues a replacement.
      await tenantTable(db, tenantId, 'invoices')
        .where({ invoice_id: invoiceId })
        .update({ credit_applied: 3000, updated_at: db.fn.now() });
      await tenantTable(db, tenantId, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant: tenantId,
        invoice_id: invoiceId,
        amount: 5000,
        payment_method: 'manual',
        status: 'completed',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      const second = await sendInvoiceEmailAction([invoiceId], '');
      expect(second.successCount).toBe(1);
      await clickEmailedPayLink(1);

      const sessions = await emulatorState('checkout-sessions');
      expect(sessions).toHaveLength(2);
      const replacementSession = sessions.find((s: any) => s.id !== originalSession.id);
      expect(replacementSession?.status).toBe('open');

      // A delayed checkout.session.expired webhook for the ORIGINAL session
      // arrives after its replacement was issued. It must target only the
      // original's row, never the newer replacement link.
      const { PaymentService } = await import('@ee/lib/payments');
      const service = await PaymentService.create(tenantId);
      const webhookResult = await service.processWebhookEvent({
        eventId: `evt_expired_${uuidv4().slice(0, 8)}`,
        eventType: 'checkout.session.expired',
        provider: 'stripe',
        payload: {
          id: `evt_expired_${uuidv4().slice(0, 8)}`,
          type: 'checkout.session.expired',
          data: { object: { id: originalSession.id } },
        },
        invoiceId,
        status: 'cancelled',
        externalLinkId: originalSession.id,
      });
      expect(webhookResult.success).toBe(true);

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      const originalLink = links.find((l) => l.external_link_id === originalSession.id);
      const replacementLink = links.find((l) => l.external_link_id === replacementSession?.id);
      expect(originalLink?.status).toBe('expired');
      expect(replacementLink?.status).toBe('active');

      // The replacement's provider session remains open.
      const afterSessions = await emulatorState('checkout-sessions');
      const replacement = afterSessions.find((s: any) => s.id === replacementSession?.id);
      expect(replacement?.status).toBe('open');
    }, HOOK_TIMEOUT);
  });

  describe('shared billing-recipient resolver precedence', () => {
    it('walks the full precedence: contact > billing_email > billing location > default location > none', async () => {
      await resetSharedState();
      const { resolveInvoiceBillingRecipient } = await import('@alga-psa/billing/services');
      const contactEmail = `contact-${uuidv4().slice(0, 8)}@acme.test`;
      const billingEmail = `billing-${uuidv4().slice(0, 8)}@acme.test`;
      const billingLocationEmail = `bloc-${uuidv4().slice(0, 8)}@acme.test`;
      const defaultLocationEmail = `dloc-${uuidv4().slice(0, 8)}@acme.test`;

      // 1. Billing contact with a valid email wins.
      let clientId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, contactEmail);
      await tenantTable(db, tenantId, 'clients').where({ client_id: clientId }).update({ billing_email: billingEmail });
      let resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(resolved.recipientSource).toBe('billing_contact');
      expect(resolved.recipientEmail).toBe(contactEmail);
      expect(resolved.recipientName).toBe('Jane Billing');

      // 2. A contact row with a blank email never blocks clients.billing_email.
      clientId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, '   ');
      await tenantTable(db, tenantId, 'clients').where({ client_id: clientId }).update({ billing_email: billingEmail });
      resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(resolved.recipientSource).toBe('billing_email');
      expect(resolved.recipientEmail).toBe(billingEmail);

      // 3. No billing email: the active billing location email wins.
      clientId = uuidv4();
      await seedClientRow(db, tenantId, clientId, 'Location Precedence');
      await tenantTable(db, tenantId, 'client_locations').where({ client_id: clientId }).update({
        email: billingLocationEmail,
        is_billing_address: true,
        is_default: false,
      });
      resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(resolved.recipientSource).toBe('billing_location');
      expect(resolved.recipientEmail).toBe(billingLocationEmail);

      // 4. No billing-location email: the active default location email wins.
      clientId = uuidv4();
      await seedClientRow(db, tenantId, clientId, 'Default Location');
      await tenantTable(db, tenantId, 'client_locations').where({ client_id: clientId }).update({
        email: defaultLocationEmail,
        is_billing_address: false,
        is_default: true,
      });
      resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(resolved.recipientSource).toBe('default_location');
      expect(resolved.recipientEmail).toBe(defaultLocationEmail);

      // 5. Nothing valid anywhere yields an explicit no-recipient result.
      clientId = uuidv4();
      await seedClientRow(db, tenantId, clientId, 'No Recipient');
      await tenantTable(db, tenantId, 'client_locations').where({ client_id: clientId }).update({
        email: '',
        is_active: false,
      });
      resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(resolved.recipientSource).toBe('none');
      expect(resolved.recipientEmail).toBe('');
    }, HOOK_TIMEOUT);

    it('never reads across tenants: an identical second tenant resolves its own data', async () => {
      await resetSharedState();
      const { resolveInvoiceBillingRecipient } = await import('@alga-psa/billing/services');
      const otherTenantId = uuidv4();
      await tenantRows(db).insert({
        tenant: otherTenantId,
        client_name: 'Second Tenant',
        email: 'second@test.co',
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

      const contactEmail = `iso-${uuidv4().slice(0, 8)}@acme.test`;
      const clientId = uuidv4();
      await seedClientWithBillingContact(db, otherTenantId, clientId, contactEmail);

      const resolved = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId: otherTenantId, clientId });
      expect(resolved.recipientSource).toBe('billing_contact');
      expect(resolved.recipientEmail).toBe(contactEmail);

      // The same client id in the primary tenant has no data, so a cross-tenant
      // read would fail; resolution from the primary tenant returns 'none'.
      const primary = await resolveInvoiceBillingRecipient({ knexOrTrx: db, tenantId, clientId });
      expect(primary.recipientSource).toBe('none');
      expect(primary.recipientEmail).toBe('');
    }, HOOK_TIMEOUT);
  });

  describe('credit application reconciles active Checkout links through the real UI action', () => {
    async function seedLegacyOpenCheckout() {
      const { clientId, invoiceId, profileId, rows } = await seedDirectCollectionInvoice(false);
      const { creditId } = await seedClientCredit(db, tenantId, clientId, 15_000);
      await rows('credit_tracking').where({ credit_id: creditId }).update({ billing_profile_id: profileId });
      setActiveActor({ user_id: MSP_ACTOR_USER_ID, user_type: 'internal', tenant: tenantId, roles: [{ role_name: 'Admin' }] });
      const { PaymentService } = await import('@ee/lib/payments');
      const checkout = await PaymentService.create(tenantId);
      const link = await checkout.getOrCreatePaymentLink(invoiceId);
      if (!link) throw new Error('Expected a Stripe Checkout link');
      const session = stripeCore.getCheckoutSession(link.externalLinkId);
      expect(session).toMatchObject({ status: 'open', payment_status: 'unpaid', payment_intent: null });
      expect(session.metadata).toMatchObject({ tenant_id: tenantId, invoice_id: invoiceId });
      expect(session.metadata).not.toHaveProperty('payment_link_id');
      expect(session.metadata).not.toHaveProperty('psa_checkout_reservation');
      const localLink = rows('invoice_payment_links').where({ invoice_id: invoiceId, external_link_id: session.id });
      // Main's pre-deployment writer recorded just the customer and the deferred intent.
      const legacyMetadata = { stripe_customer_id: session.customer, payment_intent: null };
      await localLink.clone().update({ metadata: legacyMetadata });
      expect((await localLink.clone().first()).metadata).toEqual(legacyMetadata);
      return { clientId, invoiceId, checkout, session, localLink, rows };
    }

    it.each([5_000, 15_000])('applies %i cents of flag-off credit after retiring a verified legacy Checkout', async (amount) => {
      featureFlags.setOverride('alga-pay', false);
      try {
        const { clientId, invoiceId, checkout, session, localLink, rows } = await seedLegacyOpenCheckout();
        const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
        expect(await applyCreditToInvoice(clientId, invoiceId, amount)).toBeUndefined();
        expect(await localLink.clone().first()).toMatchObject({ status: 'expired' });
        expect(stripeCore.getCheckoutSession(session.id)).toMatchObject({ status: 'expired', payment_status: 'unpaid' });
        const invoice = await rows('invoices').where({ invoice_id: invoiceId }).first();
        expect(Number(invoice.credit_applied)).toBe(amount);
        expect(await rows('invoice_payments').where({ invoice_id: invoiceId })).toHaveLength(0);

        const replacement = await checkout.getOrCreatePaymentLink(invoiceId);
        if (amount === 15_000) {
          expect(replacement).toBeNull();
        } else {
          expect(replacement?.externalLinkId).toBeTruthy();
          expect(replacement?.externalLinkId).not.toBe(session.id);
          expect(stripeCore.getCheckoutSession(replacement!.externalLinkId))
            .toMatchObject({ status: 'open', amount_total: 10_000 });
        }
      } finally {
        featureFlags.clearOverride('alga-pay');
      }
    }, HOOK_TIMEOUT);

    it.each([false, true])('holds flag-off credit through uncertain legacy expiry (payment starts before retry=%s)', async (processing) => {
      featureFlags.setOverride('alga-pay', false);
      try {
        const { clientId, invoiceId, session, localLink, rows } = await seedLegacyOpenCheckout();
        const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
        const held = { actionError: expect.stringMatching(/direct payment/i) };

        await controlPost('faults/operation-fault/arm', {
          operation: 'checkout.sessions.expire', status: 500, code: 'api_error',
          message: 'Simulated Stripe outage', remaining: 5,
        });
        expect(await applyCreditToInvoice(clientId, invoiceId, 5_000)).toMatchObject(held);
        expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
        expect(stripeCore.getCheckoutSession(session.id).status).toBe('open');
        await controlPost('faults/operation-fault/disarm', {});

        if (processing) {
          stripeCore.failSession(session.id);
          Object.assign(session, { status: 'complete', payment_status: 'unpaid' });
          stripeCore.paymentIntents.get(session.payment_intent!)!.status = 'processing';
          expect(await applyCreditToInvoice(clientId, invoiceId, 15_000)).toMatchObject(held);
          expect(await localLink.clone().first()).toMatchObject({ status: 'expire_pending' });
        } else {
          expect(await applyCreditToInvoice(clientId, invoiceId, 15_000)).toBeUndefined();
          expect(await localLink.clone().first()).toMatchObject({ status: 'expired' });
          expect(stripeCore.getCheckoutSession(session.id).status).toBe('expired');
        }
        expect(Number((await rows('invoices').where({ invoice_id: invoiceId }).first()).credit_applied))
          .toBe(processing ? 0 : 15_000);
      } finally {
        featureFlags.clearOverride('alga-pay');
      }
    }, HOOK_TIMEOUT);

    it('retires the active Checkout link when credit pays the invoice off through applyCreditToInvoice', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `credit-full-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);
      await seedClientCredit(db, tenantId, clientId, 32000);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      // Real email-send path: creates the provider-active Checkout session and
      // link row for the full 32,000-cent balance.
      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const send = await sendInvoiceEmailAction([invoiceId], '');
      expect(send.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');
      const linksBefore = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(linksBefore).toHaveLength(1);
      expect(linksBefore[0].status).toBe('active');
      expect(Number(linksBefore[0].amount)).toBe(32000);

      // Apply the full balance through the REAL withAuth-wrapped UI action,
      // never the internal engine directly.
      const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
      const result = await applyCreditToInvoice(clientId, invoiceId, 32000);
      expect(result, JSON.stringify(result)).toBeUndefined();

      const invoice = await tenantTable(db, tenantId, 'invoices').where({ invoice_id: invoiceId }).first();
      expect(Number(invoice.credit_applied)).toBe(32000);

      // The link leaves active and the provider session is expired/uncompletable:
      // a fully credited invoice must not keep a chargeable full-balance session.
      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 0,
      });

      const sessionsAfter = await emulatorState('checkout-sessions');
      expect(sessionsAfter).toHaveLength(1);
      expect(sessionsAfter[0].id).toBe(session.id);
      expect(sessionsAfter[0].status).toBe('expired');
    }, HOOK_TIMEOUT);

    it('retires the stale full-balance link when a partial credit reduces the balance through applyCreditToInvoice', async () => {
      await resetSharedState();
      const clientId = uuidv4();
      const invoiceId = uuidv4();
      await seedClientWithBillingContact(db, tenantId, clientId, `credit-partial-${uuidv4().slice(0, 8)}@acme.test`);
      await seedFinalizedInvoice(db, tenantId, clientId, invoiceId, 32000);
      await upsertProviderConfig(db, tenantId);
      await seedClientCredit(db, tenantId, clientId, 12000);

      setActiveActor({
        user_id: MSP_ACTOR_USER_ID,
        user_type: 'internal',
        tenant: tenantId,
        roles: [{ role_name: 'Admin' }],
      });

      const { sendInvoiceEmailAction } = await import('@alga-psa/billing/actions/invoiceJobActions');
      const send = await sendInvoiceEmailAction([invoiceId], '');
      expect(send.successCount).toBe(1);

      // The email carries a durable /pay link; the Checkout session is minted on click.
      await clickEmailedPayLink(0);
      const [session] = await emulatorState('checkout-sessions');
      expect(session.status).toBe('open');

      const { applyCreditToInvoice } = await import('@alga-psa/billing/actions/creditActions');
      const result = await applyCreditToInvoice(clientId, invoiceId, 12000);
      expect(result, JSON.stringify(result)).toBeUndefined();

      const invoice = await tenantTable(db, tenantId, 'invoices').where({ invoice_id: invoiceId }).first();
      expect(Number(invoice.credit_applied)).toBe(12000);
      // The UI action never derives a terminal status (that is the REST
      // endpoint's contract), so the invoice stays payable at 20,000 cents and
      // the stale-amount link is retired for the reduced balance — not as a
      // terminal invoice_not_payable retirement.
      expect(invoice.status).toBe('sent');

      const links = await tenantTable(db, tenantId, 'invoice_payment_links')
        .where({ invoice_id: invoiceId });
      expect(links).toHaveLength(1);
      expect(links[0].status).toBe('expired');
      expect(links[0].metadata).toMatchObject({
        stale_balance: true,
        stored_amount: 32000,
        current_balance: 20000,
      });

      const sessionsAfter = await emulatorState('checkout-sessions');
      expect(sessionsAfter).toHaveLength(1);
      expect(sessionsAfter[0].id).toBe(session.id);
      expect(sessionsAfter[0].status).toBe('expired');
    }, HOOK_TIMEOUT);
  });

  async function deliverStripeWebhook(event: unknown, expectedStatus = 200) {
    const { NextRequest } = await import('next/server');
    const { POST } = await import('@alga-psa/integrations/webhooks/stripe/paymentsTenantRoute');
    const body = JSON.stringify(event);
    const req = new NextRequest(`http://localhost/api/webhooks/stripe/payments/${tenantId}`, {
      method: 'POST', body, headers: { 'stripe-signature': signStripePayload(body, 'whsec_algasim') },
    });
    const response = await POST(req, { params: { tenantId } });
    expect(response.status).toBe(expectedStatus);
    return response.json();
  }

  async function emulatorState(view: string): Promise<any[]> {
    const response = await fetch(`${stripeControlUrl}/control/stripe/state/${view}`);
    const body = await response.json();
    return body.result ?? [];
  }

  async function controlPost(path: string, body: unknown): Promise<void> {
    const response = await fetch(`${stripeControlUrl}/control/stripe/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.ok, `control ${path}: ${response.status}`).toBe(true);
  }

  /**
   * The server vitest suite shuffles test order, so every test starts from a
   * clean emulator (sessions/customers/faults) and an empty capture queue.
   */
  async function resetSharedState(): Promise<void> {
    await controlPost('reset', {});
    capturedEmails.length = 0;
    loggerError.mockClear();
  }
});

async function upsertProviderConfig(db: Knex, tenantId: string): Promise<void> {
  await tenantTable(db, tenantId, 'payment_provider_configs')
    .insert({
      config_id: uuidv4(),
      tenant: tenantId,
      provider_type: 'stripe',
      is_enabled: true,
      is_default: true,
      configuration: JSON.stringify({ publishable_key: 'pk_test_algasim' }),
      credentials_vault_path: 'secrets/stripe',
      // The webhook route verifies against the secret the connection publishes.
      webhook_secret_vault_path: `tenant/${tenantId}/stripe_payment_webhook_secret`,
      settings: JSON.stringify({
        paymentLinkExpirationHours: 24,
        paymentLinksInEmails: true,
        sendPaymentConfirmations: true,
      }),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    })
    .onConflict(['tenant', 'provider_type'])
    .merge(['configuration', 'credentials_vault_path', 'webhook_secret_vault_path', 'settings', 'updated_at']);
}

async function seedClientRow(
  db: Knex,
  tenantId: string,
  clientId: string,
  clientName: string
): Promise<void> {
  const uniqueName = `${clientName} ${clientId.slice(0, 8)}`;
  await tenantTable(db, tenantId, 'clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: uniqueName,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await tenantTable(db, tenantId, 'client_locations').insert({
    location_id: uuidv4(),
    tenant: tenantId,
    client_id: clientId,
    location_name: 'Billing',
    address_line1: '1 Billing Way',
    city: 'Testville',
    country_code: 'US',
    country_name: 'United States',
    is_billing_address: true,
    is_default: true,
    is_active: true,
    email: `location-${uuidv4().slice(0, 8)}@acme.test`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
}

async function seedClientWithBillingContact(
  db: Knex,
  tenantId: string,
  clientId: string,
  contactEmail: string
): Promise<void> {
  await seedClientRow(db, tenantId, clientId, 'Acme Corporation');
  const contactId = uuidv4();
  await tenantTable(db, tenantId, 'contacts').insert({
    contact_name_id: contactId,
    tenant: tenantId,
    full_name: 'Jane Billing',
    email: contactEmail,
    client_id: clientId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  await tenantTable(db, tenantId, 'clients')
    .where({ client_id: clientId })
    .update({ billing_contact_id: contactId });
}

async function seedClientLocation(
  db: Knex,
  tenantId: string,
  clientId: string,
  input: {
    locationId: string;
    email: string;
    isBilling: boolean;
    isDefault: boolean;
    createdAt: Date;
  }
): Promise<void> {
  await tenantTable(db, tenantId, 'client_locations').insert({
    location_id: input.locationId,
    tenant: tenantId,
    client_id: clientId,
    location_name: `Location ${input.locationId.slice(-4)}`,
    address_line1: '1 Billing Way',
    city: 'Testville',
    country_code: 'US',
    country_name: 'United States',
    is_billing_address: input.isBilling,
    is_default: input.isDefault,
    is_active: true,
    email: input.email,
    created_at: input.createdAt,
    updated_at: input.createdAt,
  });
}

async function seedFinalizedInvoice(
  db: Knex,
  tenantId: string,
  clientId: string,
  invoiceId: string,
  totalAmountCents: number
): Promise<void> {
  await tenantTable(db, tenantId, 'invoices').insert({
    invoice_id: invoiceId,
    tenant: tenantId,
    client_id: clientId,
    invoice_number: `INV-${invoiceId.slice(0, 8).toUpperCase()}`,
    total_amount: totalAmountCents,
    // The credit engine caps an application at subtotal + tax, not total_amount,
    // so an invoice seeded without them accepts no credit at all and the apply
    // call succeeds having done nothing. Keep the three consistent.
    subtotal: totalAmountCents,
    tax: 0,
    credit_applied: 0,
    currency_code: 'USD',
    status: 'sent',
    invoice_type: 'invoice',
    invoice_date: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    due_date: new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString(),
    finalized_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  // A finalized invoice always carries its charges, and the credit engine caps
  // an application at the eligible charge total rather than at total_amount.
  // Without a charge row the invoice accepts no credit and applyCreditToInvoice
  // succeeds having applied nothing.
  await tenantTable(db, tenantId, 'invoice_charges').insert({
    tenant: tenantId,
    item_id: uuidv4(),
    invoice_id: invoiceId,
    description: 'Seeded charge for payment-link reconciliation',
    quantity: 1,
    unit_price: totalAmountCents,
    total_price: totalAmountCents,
    net_amount: totalAmountCents,
    tax_rate: 0,
    tax_amount: 0,
    is_manual: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
}

/**
 * Seeds a client credit the way issueCreditToClient does: a completed
 * credit_issuance transaction plus its credit_tracking draw-down row (the
 * derived available-credit source for the apply-credit engine).
 */
async function seedClientCredit(
  db: Knex,
  tenantId: string,
  clientId: string,
  amountCents: number
): Promise<{ creditId: string; transactionId: string }> {
  const transactionId = uuidv4();
  const creditId = uuidv4();
  const now = new Date().toISOString();
  await tenantTable(db, tenantId, 'transactions').insert({
    transaction_id: transactionId,
    tenant: tenantId,
    client_id: clientId,
    amount: amountCents,
    type: 'credit_issuance',
    status: 'completed',
    description: 'Seeded credit for payment-link reconciliation',
    created_at: now,
    balance_after: amountCents,
    currency_code: 'USD',
  });
  await tenantTable(db, tenantId, 'credit_tracking').insert({
    credit_id: creditId,
    tenant: tenantId,
    client_id: clientId,
    transaction_id: transactionId,
    amount: amountCents,
    remaining_amount: amountCents,
    created_at: now,
    expiration_date: null,
    is_expired: false,
    updated_at: now,
    currency_code: 'USD',
  });
  return { creditId, transactionId };
}

/**
 * Bootstraps a disposable database through ONE Knex migrator over the combined
 * CE + EE migration chains (as the admin role), then seeds it. Mirrors the
 * payment-integration suite's bootstrap, which the full combined chain relies
 * on for cross-chain table ordering (e.g. EE chat tables created before the EE
 * chat-index migration runs).
 */
async function bootstrapJourneyDb(): Promise<Knex> {
  const databaseName = 'invoice_payment_links_test';
  const dbHost = process.env.DB_HOST || 'localhost';
  const dbPort = parseInt(process.env.DB_PORT || '5432', 10);
  const adminUser = process.env.DB_USER_ADMIN || 'postgres';
  const adminPassword = await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123');
  const appUser = process.env.DB_USER_SERVER || 'app_user';
  const appPassword = await getSecret('db_password_server', 'DB_PASSWORD_SERVER', 'postpass123');

  const repoRoot = path.resolve(__dirname, '../../../../..');

  const adminConnection = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: 'postgres',
    },
  });

  try {
    await adminConnection.raw(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
      [databaseName]
    );
    await adminConnection.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    await adminConnection.raw(`CREATE DATABASE "${databaseName}"`);
    await adminConnection.raw(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appUser}') THEN
          CREATE ROLE ${appUser} WITH LOGIN PASSWORD '${appPassword}';
        ELSE
          ALTER ROLE ${appUser} WITH LOGIN PASSWORD '${appPassword}';
        END IF;
      END;
    $$;`);
    await adminConnection.raw(`ALTER DATABASE "${databaseName}" OWNER TO ${appUser}`);
    await adminConnection.raw(`GRANT ALL PRIVILEGES ON DATABASE "${databaseName}" TO ${appUser}`);
    if (adminUser !== appUser) {
      await adminConnection.raw(`GRANT ${adminUser} TO ${appUser}`);
    }
  } finally {
    await adminConnection.destroy().catch(() => undefined);
  }

  const db = knex({
    client: 'pg',
    connection: {
      host: dbHost,
      port: dbPort,
      user: adminUser,
      password: adminPassword,
      database: databaseName,
    },
    migrations: {
      directory: path.join(repoRoot, 'server', 'migrations'),
    },
    seeds: {
      directory: path.join(repoRoot, 'server', 'seeds', 'dev'),
    },
  });

  await db.raw('CREATE EXTENSION IF NOT EXISTS "pgcrypto"');
  await db.raw('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
  // Citus-distribution probes run inside dozens of migrations; on plain
  // Postgres each one errors server-side before its try/catch concludes "not
  // Citus". An empty stand-in catalog makes every probe succeed.
  await db.raw('CREATE TABLE IF NOT EXISTS public.pg_dist_partition (logicalrelid regclass)');

  await db.migrate.latest({
    directory: [
      path.join(repoRoot, 'server', 'migrations'),
      path.join(repoRoot, 'ee', 'server', 'migrations'),
    ],
    loadExtensions: ['.cjs', '.js'],
  });
  await db.seed.run({
    directory: path.join(repoRoot, 'server', 'seeds', 'dev'),
    loadExtensions: ['.cjs', '.js'],
  });

  const safeAppUser = appUser.replace(/[^a-zA-Z0-9_]/g, '');
  await db.raw(`ALTER ROLE ${safeAppUser} RESET idle_in_transaction_session_timeout`);
  await db.raw(`ALTER ROLE ${safeAppUser} RESET lock_timeout`);

  return db;
}

async function ensureTenant(connection: Knex): Promise<string> {  const existing = await tenantRows(connection).first<{ tenant: string }>('tenant');
  if (existing?.tenant) {
    return existing.tenant;
  }

  const newTenantId = uuidv4();
  const defaultClientId = uuidv4();
  await tenantRows(connection).insert({
    tenant: newTenantId,
    client_name: 'Invoice Payment Links Tenant',
    email: 'invoice-payment-links@test.co',
    created_at: connection.fn.now(),
    updated_at: connection.fn.now(),
  });
  // fetchTenantParty resolves the MSP sender from the tenant's default company.
  await tenantTable(connection, newTenantId, 'clients').insert({
    client_id: defaultClientId,
    tenant: newTenantId,
    client_name: 'Invoice Payment Links Tenant',
    created_at: connection.fn.now(),
    updated_at: connection.fn.now(),
  });
  await tenantTable(connection, newTenantId, 'tenant_companies').insert({
    tenant: newTenantId,
    client_id: defaultClientId,
    is_default: true,
  });
  return newTenantId;
}
