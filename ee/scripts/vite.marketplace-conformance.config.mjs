import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../..');

export default {
  resolve: {
    alias: [
      { find: /^@ee\/(.*)$/, replacement: path.resolve(repoRoot, 'ee/server/src/$1') },
      { find: /^@enterprise\/(.*)$/, replacement: path.resolve(repoRoot, 'ee/server/src/$1') },
      { find: '@shared', replacement: path.resolve(repoRoot, 'shared') },
      { find: '@alga-psa/shared', replacement: path.resolve(repoRoot, 'shared') },
      { find: /^@alga-psa\/db$/, replacement: path.resolve(repoRoot, 'packages/db/src/index.ts') },
      { find: /^@alga-psa\/db\/admin$/, replacement: path.resolve(repoRoot, 'packages/db/src/lib/admin.ts') },
      { find: /^@alga-psa\/db\/tenantDb$/, replacement: path.resolve(repoRoot, 'packages/db/src/lib/tenantDb.ts') },
      { find: /^@alga-psa\/db\/tenantTableManifest$/, replacement: path.resolve(repoRoot, 'packages/db/src/lib/tenantTableManifest.ts') },
      { find: /^@alga-psa\/db\/tenantTableMetadata$/, replacement: path.resolve(repoRoot, 'packages/db/src/lib/tenantTableMetadata.ts') },
      { find: /^@alga-psa\/db\/writeOrigin$/, replacement: path.resolve(repoRoot, 'packages/db/src/lib/writeOrigin.ts') },
      { find: /^@alga-psa\/db\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/db/src/$1') },
      { find: /^@alga-psa\/core\/secrets$/, replacement: path.resolve(repoRoot, 'packages/core/src/lib/secrets/index.ts') },
      { find: /^@alga-psa\/core\/logger$/, replacement: path.resolve(repoRoot, 'packages/core/src/lib/logger.ts') },
      { find: /^@alga-psa\/core\/lib\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/core/src/lib/$1') },
      { find: /^@alga-psa\/core\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/core/src/lib/$1') },
      { find: /^@alga-psa\/core$/, replacement: path.resolve(repoRoot, 'packages/core/src/index.ts') },
      { find: /^@alga-psa\/types$/, replacement: path.resolve(repoRoot, 'packages/types/src/index.ts') },
      { find: /^@alga-psa\/types\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/types/src/$1') },
      { find: /^@alga-psa\/validation$/, replacement: path.resolve(repoRoot, 'packages/validation/src/index.ts') },
      { find: /^@alga-psa\/validation\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/validation/src/$1') },
      { find: /^@alga-psa\/ee-stubs$/, replacement: path.resolve(repoRoot, 'packages/ee/src/index.ts') },
      { find: /^@alga-psa\/ee-stubs\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/ee/src/$1') },
      { find: /^@alga-psa\/billing$/, replacement: path.resolve(repoRoot, 'packages/billing/src/index.ts') },
      { find: /^@alga-psa\/billing\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/billing/src/$1') },
      { find: /^@alga-psa\/authorization$/, replacement: path.resolve(repoRoot, 'packages/authorization/src/index.ts') },
      { find: /^@alga-psa\/authorization\/(.*)$/, replacement: path.resolve(repoRoot, 'packages/authorization/src/$1') },
    ],
  },
};
