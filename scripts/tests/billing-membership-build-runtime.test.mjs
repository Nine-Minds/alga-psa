// Run after building the billing package and its workspace dependencies.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authorizeMembershipWrite,
  lockMembershipTarget,
} from '@alga-psa/billing/lib/billing/contractLineMembership';

test('native Node ESM loads the built billing membership subpath', () => {
  assert.match(
    import.meta.resolve('@alga-psa/billing/lib/billing/contractLineMembership'),
    /\/dist\/lib\/billing\/contractLineMembership\.mjs$/,
  );
  assert.equal(typeof authorizeMembershipWrite, 'function');
  assert.equal(typeof lockMembershipTarget, 'function');
});
