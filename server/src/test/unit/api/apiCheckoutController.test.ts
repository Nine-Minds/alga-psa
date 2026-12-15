/** ApiCheckoutController validation and error mapping (F070 / S35, T033). */
import { describe, expect, it } from 'vitest';
import { AssetCheckoutError, type AssetCheckoutErrorCode } from '@alga-psa/shared/models/assetCheckoutModel';
import {
  ApiCheckoutController,
  checkInCheckoutSchema,
  createCheckoutSchema,
  listCheckoutsQuerySchema,
  updateCheckoutSchema,
} from '@/lib/api/controllers/ApiCheckoutController';

const uuid = '11111111-1111-4111-8111-111111111111';

async function respond(error: unknown) {
  const controller = new ApiCheckoutController() as unknown as { mapError(error: unknown): Response };
  const response = controller.mapError(error);
  return { status: response.status, body: await response.json() };
}

describe('ApiCheckoutController error mapping', () => {
  it.each([
    ['checkout_not_found', 404, 'NOT_FOUND'],
    ['checkout_not_open', 409, 'CONFLICT'],
    ['already_checked_out', 409, 'CONFLICT'],
    ['insufficient_stock', 409, 'CONFLICT'],
    ['self_custody_forbidden', 403, 'FORBIDDEN'],
    ['invalid_holder_kind', 400, 'VALIDATION_ERROR'],
    ['invalid_stock_location', 400, 'VALIDATION_ERROR'],
  ] as Array<[AssetCheckoutErrorCode, number, string]>)('maps %s to %i %s with the engine reason', async (code, status, apiCode) => {
    const { status: actual, body } = await respond(new AssetCheckoutError(code, `engine said ${code}`));
    expect(actual).toBe(status);
    expect(JSON.stringify(body)).toContain(apiCode);
    expect(JSON.stringify(body)).toContain(code);
  });

  it('maps invalid JSON and schema failures to 400', async () => {
    expect((await respond(new SyntaxError('bad'))).status).toBe(400);
    const parsed = createCheckoutSchema.safeParse({});
    expect(parsed.success).toBe(false);
    expect((await respond((parsed as any).error)).status).toBe(400);
  });
});

describe('checkout request validation', () => {
  it('requires at least one of expected_checkin_at or note on PATCH', () => {
    expect(updateCheckoutSchema.safeParse({}).success).toBe(false);
    expect(updateCheckoutSchema.safeParse({ expected_checkin_at: '2026-12-31' }).success).toBe(true);
    expect(updateCheckoutSchema.safeParse({ expected_checkin_at: '2026-12-31T10:00:00Z' }).success).toBe(true);
    expect(updateCheckoutSchema.safeParse({ note: 'ok' }).success).toBe(true);
    expect(updateCheckoutSchema.safeParse({ note: null }).success).toBe(true);
  });

  it('rejects malformed dates and unknown fields on PATCH', () => {
    expect(updateCheckoutSchema.safeParse({ expected_checkin_at: 'tomorrow' }).success).toBe(false);
    expect(updateCheckoutSchema.safeParse({ expected_checkin_at: '12/31/2026' }).success).toBe(false);
    expect(updateCheckoutSchema.safeParse({ note: 'x', state: 'closed' }).success).toBe(false);
  });

  it('validates the POST body kinds and ids', () => {
    const ok = { item_kind: 'asset', item_id: uuid, holder_kind: 'user', holder_id: uuid };
    expect(createCheckoutSchema.safeParse(ok).success).toBe(true);
    expect(createCheckoutSchema.safeParse({ ...ok, item_kind: 'bundle' }).success).toBe(false);
    expect(createCheckoutSchema.safeParse({ ...ok, holder_kind: 'team' }).success).toBe(false);
    expect(createCheckoutSchema.safeParse({ ...ok, item_id: 'nope' }).success).toBe(false);
    expect(createCheckoutSchema.safeParse({ ...ok, quantity: 0 }).success).toBe(false);
    expect(createCheckoutSchema.safeParse({ ...ok, source: 'manual' }).success).toBe(false);
  });

  it('accepts an empty check-in body and caps list pagination at 100', () => {
    expect(checkInCheckoutSchema.safeParse({}).success).toBe(true);
    expect(listCheckoutsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(listCheckoutsQuerySchema.parse({}).limit).toBe(25);
    expect(listCheckoutsQuerySchema.safeParse({ status: 'rejected' }).success).toBe(false);
    expect(listCheckoutsQuerySchema.safeParse({ status: 'overdue', acceptance: 'pending' }).success).toBe(true);
  });
});
