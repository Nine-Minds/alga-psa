import { expect, it } from 'vitest';
import { withoutInlineLogos } from '@/app/msp/clients/projectDirectoryClientRows';

it('drops only an inline data-URI logo, keeping every other property and untouched rows by identity', () => {
  const inline = { client_id: 'a', properties: { logo: 'data:image/png;base64,AAAA', website: 'https://a.example', status: 'active' } };
  const hosted = { client_id: 'b', properties: { logo: 'https://cdn.example/logo.png' } };
  const none = { client_id: 'c', properties: null };
  const [a, b, c] = withoutInlineLogos([inline, hosted, none]);
  expect(a.properties).toEqual({ website: 'https://a.example', status: 'active' });
  expect(inline.properties.logo).toBe('data:image/png;base64,AAAA'); // the input row is not mutated
  expect(b).toBe(hosted);
  expect(c).toBe(none);
});
