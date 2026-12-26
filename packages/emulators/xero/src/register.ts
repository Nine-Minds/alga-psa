import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import type { XeroEmulatorCore } from './core';

export function register(reg: ControlRegistry, core: XeroEmulatorCore): void {
  reg.seeder({
    name: 'application',
    description: 'Register an OAuth application with exact callback URLs and confidential secret or required PKCE',
    params: z.discriminatedUnion('type', [
      z.object({ type: z.literal('confidential'), clientId: z.string().min(1), clientSecret: z.string().min(1), redirectUris: z.array(z.string().url()).min(1) }),
      z.object({ type: z.literal('pkce'), clientId: z.string().min(1), redirectUris: z.array(z.string().url()).min(1) }),
    ]),
    run: params => core.registerApplication(params),
  });

  reg.action({
    name: 'set-connections',
    description: 'Set the exact organisations consented to a registered application; an empty list revokes all access',
    params: z.object({ clientId: z.string().min(1), xeroTenantIds: z.array(z.string().min(1)) }),
    run: ({ clientId, xeroTenantIds }) => core.setConnections(clientId, xeroTenantIds),
  });

  reg.action({
    name: 'select-organisation',
    description: 'Place a connected organisation first in /connections, selecting Alga\'s supported default live context',
    params: z.object({ xeroTenantId: z.string().min(1) }),
    run: ({ xeroTenantId }) => core.selectOrganisation(xeroTenantId),
  });

  reg.seeder({
    name: 'organisation',
    description: 'Seed an organisation; grant application access with set-connections',
    params: z.object({ tenantId: z.string().optional(), tenantName: z.string() }),
    run: (params) => core.seedOrganisation(params),
  });

  reg.seeder({
    name: 'contact',
    description: 'Create a Xero contact (defaults to the first connected organisation)',
    params: z.object({
      name: z.string(),
      emailAddress: z.string().optional(),
      xeroTenantId: z.string().optional(),
    }),
    run: ({ name, emailAddress, xeroTenantId }) =>
      core.upsertContact(xeroTenantId ?? core.defaultTenantId, {
        Name: name,
        EmailAddress: emailAddress,
      }),
  });

  reg.seeder({
    name: 'invoice',
    description: 'Create a Xero ACCREC invoice with a single line (defaults to the first connected organisation)',
    params: z.object({
      contactId: z.string(),
      amountCents: z.number().int(),
      invoiceNumber: z.string().optional(),
      reference: z.string().optional(),
      status: z.enum(['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED', 'DELETED']).optional(),
      xeroTenantId: z.string().optional(),
    }),
    run: ({ contactId, amountCents, invoiceNumber, reference, status, xeroTenantId }) => {
      const amount = Math.round(amountCents) / 100;
      return core.upsertInvoice(xeroTenantId ?? core.defaultTenantId, {
        Type: 'ACCREC',
        InvoiceNumber: invoiceNumber,
        ...(reference !== undefined ? { Reference: reference } : {}),
        ...(status !== undefined ? { Status: status } : {}),
        Contact: { ContactID: contactId },
        LineAmountTypes: 'Exclusive',
        LineItems: [{ Description: 'Seeded line', Quantity: 1, UnitAmount: amount, LineAmount: amount }],
        SubTotal: amount,
        TotalTax: 0,
        Total: amount,
      });
    },
  });

  reg.action({
    name: 'set-invoice-number-sequence',
    description: 'Set where the organisation\'s invoice sequence continues: the next unnumbered create gets <prefix><next padded to padding digits>',
    params: z.object({
      next: z.number().int().min(1),
      prefix: z.string().optional(),
      padding: z.number().int().min(0).max(12).optional(),
    }),
    run: (params) => core.setInvoiceNumberSequence(params),
  });

  reg.action({
    name: 'clear-invoices',
    description: 'Remove stored invoices (one organisation, or all) while keeping applications, consent and tokens',
    params: z.object({ xeroTenantId: z.string().optional() }),
    run: ({ xeroTenantId }) => core.clearInvoices(xeroTenantId),
  });

  reg.action({
    name: 'rename-invoice',
    description: 'Change an invoice\'s number inside Xero, as a Xero user would',
    params: z.object({ invoiceId: z.string().min(1), invoiceNumber: z.string().min(1) }),
    run: ({ invoiceId, invoiceNumber }) =>
      core.renameInvoice(core.organisationOfInvoice(invoiceId), invoiceId, invoiceNumber),
  });

  reg.action({
    name: 'edit-invoice-tax',
    description: 'Out-of-band tax edit as if a Xero user changed line tax: updates only tax fields and recomputes tax/totals, advancing UpdatedDateUTC',
    params: z.object({
      invoiceId: z.string().min(1),
      xeroTenantId: z.string().optional(),
      lineAmountType: z.enum(['Exclusive', 'Inclusive', 'NoTax']).optional(),
      lineTaxTypes: z.array(z.string()).optional(),
      lineTaxAmounts: z.array(z.number()).optional(),
    }),
    run: ({ invoiceId, xeroTenantId, ...rest }) =>
      core.editInvoiceTax(xeroTenantId ?? core.defaultTenantId, invoiceId, rest),
  });

  reg.action({
    name: 'edit-invoice',
    description: 'Out-of-band material edit (line net amounts, add/remove lines, document number, status), recomputing tax and advancing UpdatedDateUTC',
    params: z.object({
      invoiceId: z.string().min(1),
      xeroTenantId: z.string().optional(),
      lineAmounts: z.array(z.number()).optional(),
      invoiceNumber: z.string().optional(),
      status: z.string().optional(),
      lineAmountType: z.enum(['Exclusive', 'Inclusive', 'NoTax']).optional(),
      addLines: z.array(z.object({
        amount: z.number(),
        description: z.string().optional(),
        taxType: z.string().optional(),
      })).optional(),
      removeLineIndexes: z.array(z.number().int().min(0)).optional(),
    }),
    run: ({ invoiceId, xeroTenantId, ...rest }) =>
      core.editInvoice(xeroTenantId ?? core.defaultTenantId, invoiceId, rest),
  });

  reg.action({
    name: 'expire-access-tokens',
    description: 'Expire every issued access token so the next API call 401s (exercises token refresh)',
    run: () => ({ expired: core.expireAccessTokens() }),
  });

  reg.stateView({
    name: 'authorize-requests',
    description: 'Every /identity/connect/authorize request received (client_id, scope, state, redirect_uri, issued code)',
    get: () => core.authorizeRequests,
  });

  reg.stateView({
    name: 'tokens',
    description: 'Issued access and refresh tokens with expiry and granted scope',
    get: () => core.tokens(),
  });

  reg.stateView({
    name: 'organisations',
    description: 'All seeded organisations, including those without application consent',
    get: () => core.connections(),
  });

  reg.stateView({
    name: 'invoices',
    description: 'Stored invoices across all organisations (each row carries its xeroTenantId)',
    get: () => core.invoices(),
  });

  reg.stateView({
    name: 'contacts',
    description: 'Stored contacts across all organisations (each row carries its xeroTenantId)',
    get: () => core.contacts(),
  });

  reg.stateView({
    name: 'received-requests',
    description: 'Accounting API requests received (method, path, query, If-Modified-Since, body) for asserting outbound payloads',
    get: () => core.receivedRequests,
  });

  reg.stateView({
    name: 'tax-rates',
    description: 'Modelled tax-type catalog with effective rates and components',
    get: () => core.taxRates(),
  });
}
