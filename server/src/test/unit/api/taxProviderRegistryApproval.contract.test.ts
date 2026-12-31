import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatApiRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';

const TAX_PROVIDER_PATH = /\/financial\/tax\/(avalara|provider-settings)|\/tax-provider|\/address-check|\/provider-tax-code/;
const document = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../../../../../sdk/docs/openapi/alga-openapi.ee.json'), 'utf8',
));

/** The registry takes approval from ee/docs/api-registry, not from the route's own extensions, so the two can drift. */
describe('tax provider operations in the AI tool registry', () => {
  it('need approval exactly where the published contract says so', () => {
    const published: Record<string, boolean | undefined> = {};
    for (const [url, methods] of Object.entries<Record<string, any>>(document.paths)) {
      if (!TAX_PROVIDER_PATH.test(url)) continue;
      for (const [method, { extensions }] of Object.entries(methods)) {
        if (extensions['x-chat-callable']) published[`${method} ${url}`] = extensions['x-chat-approval-required'];
      }
    }
    const registered = Object.fromEntries(chatApiRegistry
      .filter((entry) => TAX_PROVIDER_PATH.test(entry.path))
      .map((entry) => [`${entry.method} ${entry.path}`, entry.approvalRequired]));

    expect(registered).toEqual(published);
    expect(registered['post /api/v1/financial/tax/avalara/test-connection']).toBe(true);
    expect(Object.keys(registered).filter((name) => name.includes('avalara/credentials'))).toEqual([]);
  });
});
