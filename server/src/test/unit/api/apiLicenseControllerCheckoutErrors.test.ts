import { describe, expect, it } from 'vitest';
import { AssetCheckoutError, type AssetCheckoutErrorCode } from '@alga-psa/shared/models/assetCheckoutModel';
import { ApiLicenseController } from '@/lib/api/controllers/ApiLicenseController';

/** Checkout engine failures reach REST callers through the controller's error mapping. */
async function respond(code: AssetCheckoutErrorCode) {
  const controller = new ApiLicenseController() as unknown as { mapError(error: unknown): Response };
  const response = controller.mapError(new AssetCheckoutError(code, `engine said ${code}`));
  return { status: response.status, body: await response.json() };
}

describe('ApiLicenseController checkout error mapping', () => {
  it.each([
    ['product_not_found', 404, 'NOT_FOUND'],
    ['insufficient_stock', 409, 'CONFLICT'],
    ['product_not_tracked', 400, 'VALIDATION_ERROR'],
    ['unsupported_product_role', 400, 'VALIDATION_ERROR'],
    ['serialized_product_not_supported', 400, 'VALIDATION_ERROR'],
    ['invalid_quantity', 400, 'VALIDATION_ERROR'],
    ['invalid_stock_location', 400, 'VALIDATION_ERROR'],
    ['license_not_found', 404, 'NOT_FOUND'],
    ['no_seats_available', 409, 'CONFLICT'],
  ] as const)('maps %s to HTTP %i %s with the engine reason', async (code, status, apiCode) => {
    const { status: actual, body } = await respond(code);
    expect(actual).toBe(status);
    expect(JSON.stringify(body)).toContain(apiCode);
    expect(JSON.stringify(body)).toContain(code);
  });
});
