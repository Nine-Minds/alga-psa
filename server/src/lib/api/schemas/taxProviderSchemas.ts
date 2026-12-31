import { z } from 'zod';

const nullableSetting = z.union([z.string().max(64), z.null()]);

export const updateTaxProviderSettingsSchema = z
  .object({
    default_tax_provider: nullableSetting.optional()
      .describe('Provider for new invoices unless a client says otherwise, e.g. "avalara". null or "none" means no provider. Choosing a provider requires it to be connected.'),
    default_provider_tax_code: nullableSetting.optional()
      .describe('Provider tax code for services without one of their own. null or blank clears it.'),
  })
  .strict();

export const setClientTaxProviderSchema = z
  .object({
    tax_provider_override: nullableSetting
      .describe('null inherits the tenant default; "none" means explicitly no provider; otherwise a provider id such as "avalara".'),
  })
  .strict();

export const setServiceProviderTaxCodeSchema = z
  .object({
    provider_tax_code: nullableSetting
      .describe('The provider\'s tax code for this service. null or blank uses the tenant default code.'),
  })
  .strict();

/**
 * Documents the body. It is validated by the provider itself, so that a refusal
 * names fields only and never repeats a submitted value.
 */
export const avalaraCredentialsRequestSchema = z.object({
  accountId: z.string().min(1).describe('Avalara account ID.'),
  licenseKey: z.string().min(1).describe('Avalara license key. Write-only: no endpoint returns it.'),
  companyCode: z.string().min(1).describe('Avalara company code. Write-only.'),
  environment: z.enum(['sandbox', 'production']).describe('Which Avalara environment the account belongs to. Write-only.'),
});

export const taxCodeSearchQuerySchema = z.object({
  query: z.string().min(2).max(100).describe('Text contained in the tax code description, or in the code.'),
  by: z.enum(['description', 'code']).optional().describe('What to match. Default description.'),
  limit: z.coerce.number().int().min(1).max(100).optional().describe('Most results to return. Default 50.'),
});
