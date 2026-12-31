import { ApplicationFailure } from '@temporalio/activity';
import { getAdminConnection } from '@alga-psa/db/admin.js';
import {
  interpretRegisterResponse,
  licenseKeyStateUpdate,
  licenseTenantMismatch,
  readRegisterBody,
  registerFailureCode,
  registerFailureMessage,
  registrationStateUpdate,
  resolveApplianceId,
  verifyLicense,
} from '@alga-psa/licensing';

const DEFAULT_SERVICE_URL = 'https://license.nineminds.com';

function fail(message: string, code: string): never {
  throw ApplicationFailure.nonRetryable(message, code);
}

function tenantFromToken(token: unknown): string | null {
  if (typeof token !== 'string' || !token) return null;
  const verified = verifyLicense(token);
  return verified.valid ? verified.claims.aud ?? null : null;
}

function serviceUrl(row: any): string {
  if (process.env.ALGA_LICENSE_SERVICE_URL) return process.env.ALGA_LICENSE_SERVICE_URL.replace(/\/$/, '');
  try { return new URL(row.check_in_url).origin; } catch { return DEFAULT_SERVICE_URL; }
}

/**
 * The tenant the installation license belongs to. It comes from the
 * installation's own `tenants` rows; the stored license may be the wrong one
 * being replaced, so its `aud` only settles what those rows leave open.
 *
 * A co-managed customer workspace never owns the installation license (its
 * sponsoring MSP does). When several other workspaces remain, the stored
 * license decides if it names one of them, otherwise the oldest — the workspace
 * created at install — does.
 */
async function installationTenant(knex: any, storedToken: unknown): Promise<string | null> {
  const tenants: Array<{ tenant: string; product_code: string | null }> = await knex('tenants')
    .select('tenant', 'product_code').orderBy('created_at').orderBy('tenant'); // NULL created_at sorts last
  const owners = tenants.filter((row) => row.product_code !== 'co_managed').map((row) => row.tenant);
  if (owners.length === 1) return owners[0];
  const tokenTenant = tenantFromToken(storedToken);
  if (owners.length === 0) return tokenTenant;
  return tokenTenant && owners.includes(tokenTenant) ? tokenTenant : owners[0];
}

async function context(knex: any) {
  const row = await knex('license_state').orderBy('id').first();
  if (!row) fail('Not a self-hosted install', 'not_self_host');
  return { row, tenantId: await installationTenant(knex, row.license_token), applianceId: resolveApplianceId(row) };
}

export async function applianceLicenseRedeemActivity(input: { claimCode: string }) {
  const knex = await getAdminConnection();
  const { row, tenantId, applianceId } = await context(knex);
  const baseUrl = serviceUrl(row);
  const response = await fetch(`${baseUrl}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      claim_code: String(input.claimCode || '').trim().toUpperCase().replace(/[\s-]/g, ''),
      appliance_id: applianceId, tenant_id: tenantId,
    }),
  });
  const body = await readRegisterBody(response); // Throws when the connection drops: Temporal retries.
  // Shared with the License page action: only `activated` may be stored.
  const result = interpretRegisterResponse(response.status, body, tenantId);
  // Transient: Temporal retries. Every refusal is final for this code.
  if (result.kind === 'server_error') throw new Error(`License service failed: HTTP ${result.httpStatus}`);
  // The message is readable on its own: a host console older than this worker may not map the code.
  if (result.kind !== 'activated') fail(registerFailureMessage(result), registerFailureCode(result));
  await knex('license_state').where({ id: row.id }).update({
    ...registrationStateUpdate(result, applianceId), updated_at: knex.fn.now(),
  });
  return {
    edition: result.edition || result.claims.tier, tenantId: result.tenantId || tenantId,
    licenseToken: result.licenseToken, applianceCredential: result.applianceCredential,
    checkInUrl: result.checkInUrl, applianceId,
  };
}

export async function applianceLicenseApplyActivity(input: { licenseKey: string }) {
  const knex = await getAdminConnection();
  const { row, tenantId } = await context(knex);
  const token = String(input.licenseKey || '').trim();
  const verified = verifyLicense(token);
  if (!verified.valid) fail(`License is invalid: ${verified.reason}`, 'invalid_license');
  if (verified.claims.exp * 1000 <= Date.now()) fail('License has expired', 'expired_license');
  if (licenseTenantMismatch(verified.claims, tenantId)) fail('License belongs to a different tenant', 'tenant_mismatch');
  await knex('license_state').where({ id: row.id }).update({
    ...licenseKeyStateUpdate(token, row.license_token, tenantId), updated_at: knex.fn.now(),
  });
  return { edition: verified.claims.tier, expiresAt: new Date(verified.claims.exp * 1000).toISOString() };
}
