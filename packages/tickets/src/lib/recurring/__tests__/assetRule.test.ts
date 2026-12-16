import { describe, expect, it } from 'vitest';
import { splitRecurringAssetRule } from '../assetRule';

/**
 * Only the split is tested here: the matching itself is the shared asset-condition module's, and its
 * suites (shared/lib/assets/__tests__) own the NULL handling, the patch derivation and the status scope.
 * What this package decides is which half of a stored rule is a condition and which is scope.
 */
describe('splitting a stored asset rule for the shared query', () => {
  it('sends conditions to the conditions and scope to the scope', () => {
    const split = splitRecurringAssetRule({
      pending_patches_at_least: 10,
      has_failed_patches: false,
      asset_types: ['workstation'],
      rmm_managed: true,
    }, 'client-1');

    expect(split.conditions).toEqual({ pending_patches_at_least: 10, has_failed_patches: false });
    expect(split.scope).toEqual({ client_id: 'client-1', asset_types: ['workstation'], rmm_managed: true });
  });

  it('scopes to the client the occurrence is being generated for', () => {
    expect(splitRecurringAssetRule({}, 'client-9').scope).toEqual({ client_id: 'client-9' });
  });

  it('leaves the client out when the editor previews a draft across every client', () => {
    expect(splitRecurringAssetRule({ pending_patches_at_least: 1 }, null).scope).toEqual({});
  });

  it('does not pass an empty type list as a restriction', () => {
    expect(splitRecurringAssetRule({ asset_types: [] }, 'client-1').scope).toEqual({ client_id: 'client-1' });
  });

  it('keeps a false rmm_managed, which asks for unmanaged devices', () => {
    expect(splitRecurringAssetRule({ rmm_managed: false }, 'client-1').scope)
      .toEqual({ client_id: 'client-1', rmm_managed: false });
  });
});
