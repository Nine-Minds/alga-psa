import { createAuthorizationKernelWithDefaultRbac } from '../adapters/rbac';
import { resolveBundleNarrowingRulesForEvaluation } from '../bundles/service';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  resolveDefaultBuiltinRelationshipRules,
  type AuthorizationKernel,
} from '../kernel';

/** Built-in rules narrowed by the bundles of the person and of the key: the kernel of the Enterprise API, without its server. */
export async function createRestAuthorizationKernel(): Promise<AuthorizationKernel> {
  return createAuthorizationKernelWithDefaultRbac({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ resolveRelationshipRules: resolveDefaultBuiltinRelationshipRules }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => (input.knex ? resolveBundleNarrowingRulesForEvaluation(input.knex, input) : []),
    }),
  });
}
