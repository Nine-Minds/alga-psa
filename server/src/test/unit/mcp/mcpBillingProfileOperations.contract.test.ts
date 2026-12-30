import { describe, expect, it } from 'vitest';
import { chatApiRegistry as ceEntries } from '@/lib/mcp/registry.generated';
import { chatApiRegistry as eeEntries } from '@ee/chat/registry/apiRegistry.generated';

/**
 * An MCP client can only do what the generated registries describe. These are
 * the operations that manage billing profiles and invoice by them.
 */
const PROFILE = '/api/v1/clients/{id}/billing-profiles';
const OPERATIONS: Array<[method: string, path: string, bodyFields: string[]]> = [
  ['get', PROFILE, []],
  ['post', PROFILE, ['name', 'bills_separately']],
  ['get', `${PROFILE}/{profileId}`, []],
  ['put', `${PROFILE}/{profileId}`, ['name', 'bills_separately', 'billing_cycle', 'is_active', 'is_default']],
  ['delete', `${PROFILE}/{profileId}`, []],
  ['get', '/api/v1/contracts/{contractId}/billing-trace', []],
  ['get', '/api/v1/invoices/billable-periods', []],
  ['post', '/api/v1/invoices/preview', ['selector_input', 'selector_inputs']],
  ['post', '/api/v1/invoices/generate', ['selector_input', 'selector_inputs']],
];

describe.each([['CE', ceEntries], ['EE', eeEntries]])('billing profile operations in the %s registry', (_edition, entries) => {
  it.each(OPERATIONS)('%s %s', (method, operationPath, bodyFields) => {
    const entry = entries.find((candidate) => candidate.method === method && candidate.path === operationPath);
    expect(entry).toBeDefined();
    expect(Object.keys((entry as any).requestBodySchema?.properties ?? {})).toEqual(expect.arrayContaining(bodyFields));
  });
});
