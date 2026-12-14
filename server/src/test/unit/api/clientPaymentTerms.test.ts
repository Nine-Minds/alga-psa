import { expect, it } from 'vitest';
import { createClientSchema, updateClientSchema } from '../../../lib/api/schemas/client';

it.each([createClientSchema, updateClientSchema])('validates canonical terms and preserves free text properties', schema => {
  const client = { client_name: 'Acme', billing_cycle: 'monthly', properties: { payment_terms: 'By agreement' } };
  for (const payment_terms of ['net_7', '897f049a-0592-4c54-ab0d-f76fd4da0bbd', '', null]) {
    expect(schema.parse({ ...client, payment_terms })).toMatchObject({ payment_terms, properties: client.properties });
  }
  expect(schema.safeParse({ ...client, payment_terms: 'By agreement' }).success).toBe(false);
});
