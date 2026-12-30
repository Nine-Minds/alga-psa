import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { AvataxWireError } from './core';
import type { AvataxCompany, AvataxEmulatorCore, AvataxRate, AvataxTaxCode, AvataxTransaction } from './core';

function control<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof AvataxWireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

const withoutRequest = ({ request: _request, ...doc }: AvataxTransaction) => doc;

export function register(reg: ControlRegistry, core: AvataxEmulatorCore): void {
  const maskedConfig = () => ({ ...core.config, licenseKey: '••••' });

  reg.action({
    name: 'configure',
    description: 'Set the accepted accountId and licenseKey, and the postal codes address validation cannot find',
    params: z.object({
      accountId: z.string().regex(/^\d+$/).optional(),
      licenseKey: z.string().min(8).optional(),
      unresolvablePostalCodes: z.array(z.string()).optional(),
    }),
    run: (patch) => { Object.assign(core.config, patch); return maskedConfig(); },
  });

  reg.seeder({
    name: 'company',
    description: 'Create a company, or replace the one with this companyCode; isActive false makes its transactions fail',
    params: z.object({ companyCode: z.string().min(1), name: z.string().optional(), isDefault: z.boolean().optional(), isActive: z.boolean().optional() }),
    run: (input) => ({ company: core.addCompany(input as Partial<AvataxCompany> & { companyCode: string }) }),
  });

  reg.seeder({
    name: 'tax-code',
    description: 'Add a tax code to the list callers can search',
    params: z.object({ taxCode: z.string().min(1).max(25), description: z.string().optional(), taxCodeTypeId: z.string().optional(), isActive: z.boolean().optional() }),
    run: (input) => ({ taxCode: core.addTaxCode(input as Partial<AvataxTaxCode> & { taxCode: string }) }),
  });

  reg.seeder({
    name: 'rate',
    description: 'Collect tax in a region from effectiveDate on, at made-up rates per jurisdiction. nontaxableTaxCodes are not taxable there. A region without a rate calculates 0',
    params: z.object({
      country: z.string().length(2).optional(),
      region: z.string().min(1),
      effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      jurisdictions: z.array(z.object({ jurisType: z.string(), jurisCode: z.string(), jurisName: z.string(), rate: z.number().min(0).max(1) })),
      nontaxableTaxCodes: z.array(z.string()).optional(),
    }),
    run: (input) => ({ rate: core.setRate(input as Partial<AvataxRate> & Pick<AvataxRate, 'region' | 'jurisdictions'>) }),
  });

  reg.action({
    name: 'lock-transaction',
    description: 'Report a committed transaction on a tax return, so it can no longer be voided, uncommitted or adjusted',
    params: z.object({ companyCode: z.string().min(1), code: z.string().min(1), documentType: z.string().optional() }),
    run: ({ companyCode, code, documentType }) => control(() => ({
      transaction: withoutRequest(core.lock(core.get(companyCode as string, code as string, documentType as string | undefined))),
    })),
  });

  reg.action({
    name: 'clear-requests',
    description: 'Forget the request log, so a test can count what one operation sends',
    params: z.object({}),
    run: () => { core.requests.length = 0; return { cleared: true }; },
  });

  reg.fault({
    name: 'operation-fault',
    description: 'Fail one operation ("POST /transactions/create", a trailing-* prefix, or "*") N times with a status and an AvaTax error code',
    params: z.object({
      operation: z.string().default('*'),
      status: z.number().int().min(400).max(599).default(500),
      code: z.string().default('ServerError'),
      message: z.string().default('An unexpected error occurred.'),
      remaining: z.number().int().positive().default(1),
    }),
    arm: ({ operation, status, code, message, remaining }) => core.armFault({
      operation: operation ?? '*', status: status ?? 500, code: code ?? 'ServerError', message: message ?? 'An unexpected error occurred.',
      loseResponse: false, remaining: remaining ?? 1,
    }),
    disarm: () => { core.faults.length = 0; },
  });

  reg.fault({
    name: 'lost-response',
    description: 'Perform the next N matching writes, then drop the connection before answering, so the caller cannot know they happened',
    params: z.object({ operation: z.string().default('*'), remaining: z.number().int().positive().default(1) }),
    arm: ({ operation, remaining }) => core.armFault({
      operation: operation ?? '*', status: 0, code: '', message: '', loseResponse: true, remaining: remaining ?? 1,
    }),
    disarm: () => { core.faults.length = 0; },
  });

  reg.stateView({ name: 'config', description: 'Accepted account and address settings (license key masked)', get: maskedConfig });
  reg.stateView({ name: 'companies', description: 'Companies', get: () => core.companies });
  reg.stateView({ name: 'tax-codes', description: 'Tax codes', get: () => core.taxCodes });
  reg.stateView({ name: 'rates', description: 'Regions the company collects in, with their made-up rates', get: () => core.rates });
  reg.stateView({ name: 'transactions', description: 'Recorded transactions, oldest first, including Adjusted versions; estimates are never recorded', get: () => core.transactions.map(withoutRequest) });
  reg.stateView({ name: 'requests', description: 'Requests received, oldest first, with their X-Avalara-Client header', get: () => core.requests });
  reg.stateView({ name: 'faults', description: 'Armed faults', get: () => core.faults });
}
