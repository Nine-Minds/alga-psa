// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { ticketUpdateSchema } from './ticket.schema';

describe('ticketUpdateSchema server-owned columns', () => {
  it('rejects client-supplied update attribution', () => {
    const patch = { title: 'Hello' };
    const result = ticketUpdateSchema.safeParse({
      ...patch,
      updated_at: '2020-01-01T00:00:00.000Z',
      updated_by: '11111111-1111-4111-8111-111111111111',
    });
    expect(result.error?.issues).toContainEqual(expect.objectContaining({
      code: 'unrecognized_keys', keys: expect.arrayContaining(['updated_at', 'updated_by']),
    }));
    expect(ticketUpdateSchema.parse(patch)).toEqual(patch);
  });
});
