import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import { getAllowedDevOrigins } from './src/lib/http/devAllowedOrigins.mjs';
// build-trigger: update to force CI rebuild
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const parsePositiveInt = (value) => {
  if (value == null) return undefined;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const truthyEnv = (value) => {
  const v = String(value ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
};

let webpack = null;
try {
  webpack = require('next/dist/compiled/webpack/webpack').webpack;
} catch (error) {
  console.warn('[next.config] Webpack runtime not available (likely running Turbopack dev server); skipping NormalModuleReplacementPlugin wiring.', error.message);
}

// Determine if this is an EE build
const isEE = process.env.EDITION === 'ee' || process.env.EDITION === 'enterprise' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';

// When USE_PREBUILT is set (Docker/CI), resolve pre-built packages from dist/ instead of src/.
// Local dev always uses src/ — no extra build step required.
const usePrebuilt = truthyEnv(process.env.USE_PREBUILT);
const prebuiltDir = (pkg) => usePrebuilt ? `../packages/${pkg}/dist` : `../packages/${pkg}/src`;
const prebuiltDirAbs = (pkg) => path.join(__dirname, usePrebuilt ? `../packages/${pkg}/dist` : `../packages/${pkg}/src`);

// Export names need not mirror the source tree (rendering/* lives in src/lib/).
// Let the package manifest define both bundlers' targets so new exports work
// without maintaining a second list here.
const coreExports = Object.entries(JSON.parse(
  fs.readFileSync(path.join(__dirname, '../packages/core/package.json'), 'utf8')
).exports);
const coreSourceAliases = Object.fromEntries(coreExports.map(([subpath, entry]) => [
  `@alga-psa/core${subpath === '.' ? '' : subpath.slice(1)}`,
  `../packages/core/${entry.types.replace(/^\.\//, '')}`,
]));
const coreWebpackAliases = Object.fromEntries(coreExports.map(([subpath, entry]) => [
  // Webpack aliases are first-match: exact keys keep the root and shorter
  // exports from swallowing longer subpaths such as capability/server.
  `@alga-psa/core${subpath === '.' ? '' : subpath.slice(1)}$`,
  path.resolve(__dirname, '../packages/core', usePrebuilt ? entry.import : entry.types),
]));

// Reusable path to an empty shim for optional/native modules (used by Turbopack aliases)
const emptyShim = '../packages/ee/src/shims/empty.ts';

const appVersion = (() => {
  try {
    const pkgPath = path.join(__dirname, '../packages/core/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg?.version || 'dev';
  } catch {
    return 'dev';
  }
})();

const aliasEeEntryVariants = (aliasMap, pairs) => {
  pairs.forEach(({ fromCandidates = [], to }) => {
    fromCandidates
      .filter(Boolean)
      .forEach((candidate) => {
        aliasMap[candidate] = to;
      });
  });
};

// Optional verbose module resolution logging (enable with LOG_MODULE_RESOLUTION=1)
class LogModuleResolutionPlugin {
  apply(compiler) {
    compiler.hooks.normalModuleFactory.tap('LogModuleResolutionPlugin', (nmf) => {
      nmf.hooks.beforeResolve.tap('LogModuleResolutionPlugin', (data) => {
        try {
          if (!data) return;
          const req = data.request || '';
          if (process.env.LOG_MODULE_RESOLUTION === '1' && (req.startsWith('@ee') || req.includes('ee/server/src'))) {
            console.log('[resolve:before]', {
              request: req,
              issuer: data.contextInfo?.issuer,
              context: data.context,
            });
          }
        } catch { }
      });
      nmf.hooks.afterResolve.tap('LogModuleResolutionPlugin', (result) => {
        try {
          if (!result) return;
          const req = result.createData?.request || result.request || result.rawRequest || '';
          const res = result.resource || '';
          const hit = req.startsWith('@ee') || req.includes('ee/server/src') || res.includes('/ee/server/src/') || res.includes('/packages/ee/src/');
          if (!hit || process.env.LOG_MODULE_RESOLUTION !== '1') return;
          const mappedTo = res.includes('/ee/server/src/') ? 'EE' : (res.includes('/packages/ee/src/') ? 'CE-stub' : 'unknown');
          console.log('[resolve:after]', {
            request: req,
            resource: res,
            mappedTo,
            context: result.context,
            issuer: result.createData?.issuer || result.contextInfo?.issuer,
            descriptionFilePath: result.resourceResolveData?.descriptionFilePath,
          });
        } catch { }
      });
    });
  }
}

class EditionBuildDiagnosticsPlugin {
  constructor(options = {}) {
    this.options = {
      watchedRequests: options.watchedRequests || [
        '@product/chat/entry',
        '@product/mcp/entry',
        '@product/service-principals/entry',
        '@product/extensions/entry',
        '@product/settings-extensions/entry',
        'ee/server/src/app/msp/chat/page',
      ],
    };
  }

  apply(compiler) {
    const shouldLog = String(process.env.LOG_EDITION_DIAGNOSTICS || '').toLowerCase();
    const enabled = shouldLog === '1' || shouldLog === 'true';
    if (!enabled) {
      return;
    }

    compiler.hooks.beforeCompile.tap('EditionBuildDiagnosticsPlugin', () => {
      const editionSnapshot = {
        EDITION: process.env.EDITION,
        NEXT_PUBLIC_EDITION: process.env.NEXT_PUBLIC_EDITION,
        NODE_ENV: process.env.NODE_ENV,
        cwd: process.cwd(),
        timestamp: new Date().toISOString(),
      };
      console.log('[edition-diagnostics] build env', editionSnapshot);

      const eePaths = [
        path.join(__dirname, '../ee/server/src/app/msp/chat/page.tsx'),
        path.join(__dirname, '../ee/server/src/components/chat/Chat.tsx'),
      ];

      eePaths.forEach((candidate) => {
        console.log('[edition-diagnostics] ee artifact', {
          path: candidate,
          exists: fs.existsSync(candidate),
        });
      });
    });

    compiler.hooks.normalModuleFactory.tap('EditionBuildDiagnosticsPlugin', (nmf) => {
      nmf.hooks.afterResolve.tap('EditionBuildDiagnosticsPlugin', (result) => {
        if (!result) return;

        const request = result.request || result.rawRequest || '';
        const matched = this.options.watchedRequests.some((token) => request && request.includes(token));
        const resource = result.resource || '';

        if (!matched && !resource.includes('/ee/server/src/')) return;

        const createData = result.createData || {};
        console.log('[edition-diagnostics] module resolution', {
          request,
          resource,
          resolvedResource: resource || createData.resource || createData.resolvedModule,
          resolvedPath: createData.path,
          userRequest: createData.userRequest,
          type: createData.type,
          issuer: result.contextInfo?.issuer,
          descriptionFilePath: result.resourceResolveData?.descriptionFilePath,
        });
      });
    });
  }
}

// Next's server-action body cap (one global value, not per action). Default 26mb, from two measurements:
//  - Non-file actions (measured 2026-11, JSON-serialised worst cases): the largest legitimate body is a
//    BlockNote document at the 1,000,000-char co-managed description cap = 3.65 MB (7.1 MB if every
//    character were a quote, double-encoded); a 500-id bulk action is 19.5 KB; workflow definitions
//    are under 60 KB. 8mb would cover all of them.
//  - Actions that still carry file bytes and buffer by transport (no streaming path): co-managed
//    attachments at their 25 MiB cap (+64 KiB envelope) set the floor. 26mb is that, rounded up; the
//    KB import batch (10 MiB raw, 20 MiB worst case escaped) fits under it too. The pinning test
//    server/src/test/unit/serverActionsBodyLimit.test.ts fails if any of these outgrow the default.
//  This is not a file-size limit (that is the storage provider's maxFileSize); anything bigger goes
//  through the chunked upload session API. A body past the cap gets Next's own 413
//  ("Body exceeded 26mb limit", action-handler.js), never a truncated read. helm/values.yaml
//  (server.serverActionsBodyLimit) and helm/templates/deployment.yaml carry the same default.
const serverActionsBodyLimit = process.env.SERVER_ACTIONS_BODY_LIMIT || '26mb';
// Round 2 (memory campaign 2026-06-04): cap the static-gen / page-data worker
// pool. The default (== host CPU count) spawns one worker per core (e.g. 31 on a
// 32-core box), each loading the full app bundle (~290 MB) — the dominant build
// memory peak. Capping to a small number collapses that peak onto the (fixed,
// ~4-process) turbopack compilation floor with no wall-clock cost (static-gen is
// ~0.1s; compilation, the bulk of the build, is turbopack/Rust and unaffected by
// this count). Measured: 31→8 workers cut peak ~13.3→~10 GB and was *faster*.
// Capped at available cores so small CI runners aren't oversubscribed.
const hostParallelism = (os.availableParallelism?.() ?? os.cpus().length) || 8;
const buildCpus = parsePositiveInt(process.env.NEXT_BUILD_CPUS) ?? Math.min(4, hostParallelism);
const memoryBasedWorkersCount = truthyEnv(process.env.NEXT_BUILD_MEMORY_BASED_WORKERS_COUNT);

const nextConfig = {
  // Keep development output out of the production `.next` directory. A build
  // can clear `.next` while the board-managed dev server is running; separating
  // the outputs prevents its route manifests and compiled pages from diverging.
  // Isolated dev/test servers may override this with their own directory.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // Dev-only (ignored in production builds): Next blocks /_next/* asset, HMR,
  // and RSC requests from origins it does not recognize, which stalls
  // hydration when a phone/tablet loads the dev server by LAN IP.
  // Comma-separated hostnames, e.g. DEV_ALLOWED_ORIGINS=192.168.1.20,my-mac.local
  allowedDevOrigins: getAllowedDevOrigins(),
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION || appVersion,
    // Propagate edition to client-side code
    // When EDITION=ee, set NEXT_PUBLIC_EDITION=enterprise for client components
    NEXT_PUBLIC_EDITION: isEE ? 'enterprise' : (process.env.NEXT_PUBLIC_EDITION || 'community'),
  },
  turbopack: {
    root: path.resolve(__dirname, '..'),  // Point to the actual project root
    // Alias optional DB drivers we don't use to an empty shim for Turbopack
    resolveAlias: {
      // Fix for emoji-mart data loading in Turbopack
      '@emoji-mart/data/sets/15/native.json': path.join(__dirname, '../node_modules/@emoji-mart/data/sets/15/native.json'),
      // Base app alias
      '@': './src',
      'server/src': './src', // Add explicit alias for server/src imports
      '@alga-psa/ui': '../packages/ui/src',
      '@alga-psa/ui/': '../packages/ui/src/',
      '@alga-psa/clients': '../packages/clients/src',
      '@alga-psa/clients/': '../packages/clients/src/',
      // NB: tried switching bare-name aliases to ../packages/<pkg>/dist when
      // USE_PREBUILT=true. tsup bundles each package into a single
      // dist/index.js and downstream consumers import many sub-paths
      // (e.g. @alga-psa/ui/components/Button) which the dist doesn't expose.
      // Result: module-not-found across the build. Keep src/ aliases.
      '@alga-psa/auth': '../packages/auth/src',
      '@alga-psa/auth/': '../packages/auth/src/',
      '@alga-psa/auth/getCurrentUser': '../packages/auth/src/lib/getCurrentUser.ts',
      '@alga-psa/auth/session-bridge': '../packages/auth/src/lib/session-bridge.ts',
      '@alga-psa/auth/withAuth': '../packages/auth/src/lib/withAuth.ts',
      '@alga-psa/auth/nextAuthOptions': '../packages/auth/src/lib/nextAuthOptions.ts',
      '@alga-psa/auth/actions': '../packages/auth/src/actions/index.ts',
      '@alga-psa/auth/components': '../packages/auth/src/components/index.ts',
      '@product/service-principals/entry': (() => {
        // Keep this in the same server-relative form as the package aliases
        // above; Turbopack interpreted the absolute target as a server-relative
        // module path and could not resolve it.
        return isEE
          ? '../packages/product-service-principals/ee/entry.ts'
          : '../packages/product-service-principals/oss/entry.ts';
      })(),
      '@ee': isEE ? '../ee/server/src' : '../packages/ee/src',
      '@ee/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      // The EE entry imports this package through a tsconfig path alias. Give
      // Turbopack the edition-specific module target explicitly so it does not
      // fall back to the CE tsconfig path during compilation.
      ...(isEE ? { '@ee/lib/service-principals': '../ee/server/src/lib/service-principals' } : {}),
      // SSO provider buttons - one shared component for both editions (edition is decided at render time)
      '@alga-psa/auth/sso/entry': '../packages/auth/src/components/SsoProviderButtons.tsx',
      // Notifications package
      '@alga-psa/notifications': '../packages/notifications/src',
      '@alga-psa/notifications/': '../packages/notifications/src/',
      '@alga-psa/notifications/actions': '../packages/notifications/src/actions/index.ts',
      '@alga-psa/notifications/components': '../packages/notifications/src/components/index.ts',
      '@alga-psa/notifications/hooks': '../packages/notifications/src/hooks/index.ts',
      '@alga-psa/scheduling': '../packages/scheduling/src',
      '@alga-psa/scheduling/': '../packages/scheduling/src/',
      // @alga-psa/jobs: export names don't mirror src (./fanout -> src/lib/fanout).
      // Turbopack matches the bare key exactly, so every lib/* and mirror
      // (actions/components) subpath is listed explicitly. The wildcard exports
      // (./handlers/*, ./handler-utils/*, ./runners/*) additionally need a
      // trailing-slash key so subpath imports like
      // '@alga-psa/jobs/handlers/autoCloseTicketsHandler' resolve to src/lib/...
      // instead of falling through to the tsconfig '@alga-psa/jobs/*' -> src/*
      // mapping (which drops the lib/ segment).
      '@alga-psa/jobs': '../packages/jobs/src',
      '@alga-psa/jobs/actions': '../packages/jobs/src/actions',
      '@alga-psa/jobs/components': '../packages/jobs/src/components',
      '@alga-psa/jobs/fanout': '../packages/jobs/src/lib/fanout',
      '@alga-psa/jobs/lib/jobDescriptors': '../packages/jobs/src/lib/jobDescriptors.ts',
      '@alga-psa/jobs/runner': '../packages/jobs/src/lib/jobRunnerAccessor.ts',
      '@alga-psa/jobs/scheduler': '../packages/jobs/src/lib/jobSchedulerAccessor.ts',
      '@alga-psa/jobs/handlers': '../packages/jobs/src/lib/handlers',
      '@alga-psa/jobs/handlers/': '../packages/jobs/src/lib/handlers/',
      '@alga-psa/jobs/handler-utils': '../packages/jobs/src/lib/handler-utils',
      '@alga-psa/jobs/handler-utils/': '../packages/jobs/src/lib/handler-utils/',
      '@alga-psa/jobs/runners': '../packages/jobs/src/lib/jobs/runners',
      '@alga-psa/jobs/runners/': '../packages/jobs/src/lib/jobs/runners/',
      '@alga-psa/search': '../packages/search/src',
      '@alga-psa/search/': '../packages/search/src/',
      '@alga-psa/ee-calendar': '../ee/packages/calendar/src/index.ts',
      '@alga-psa/ee-calendar/': '../ee/packages/calendar/src/',
      '@alga-psa/ee-microsoft-teams': isEE ? '../ee/packages/microsoft-teams/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-microsoft-teams/': isEE ? '../ee/packages/microsoft-teams/src/' : '../packages/ee/src/',
      '@alga-psa/ee-threecx': isEE ? '../ee/packages/threecx/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-threecx/': isEE ? '../ee/packages/threecx/src/' : '../packages/ee/src/',
      '@alga-psa/ee-avalara': isEE ? '../ee/packages/avalara/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-avalara/': isEE ? '../ee/packages/avalara/src/' : '../packages/ee/src/',
      '@alga-psa/ee-salesbuildr': isEE ? '../ee/packages/salesbuildr/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-salesbuildr/': isEE ? '../ee/packages/salesbuildr/src/' : '../packages/ee/src/',
      '@alga-psa/ee-yeastar': isEE ? '../ee/packages/yeastar/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-yeastar/': isEE ? '../ee/packages/yeastar/src/' : '../packages/ee/src/',
      '@alga-psa/ee-zoom-phone': isEE ? '../ee/packages/zoom-phone/src/index.ts' : '../packages/ee/src/index.ts',
      '@alga-psa/ee-zoom-phone/': isEE ? '../ee/packages/zoom-phone/src/' : '../packages/ee/src/',
      '@alga-psa/ee-stubs': isEE ? '../ee/server/src' : '../packages/ee/src',
      '@alga-psa/ee-stubs/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      '@alga-psa/tags': '../packages/tags/src',
      '@alga-psa/tags/': '../packages/tags/src/',
      '@alga-psa/users': '../packages/users/src',
      '@alga-psa/users/': '../packages/users/src/',
      '@alga-psa/users/actions': '../packages/users/src/actions/index.ts',
      '@alga-psa/users/components': '../packages/users/src/components/index.ts',
      '@alga-psa/users/hooks': '../packages/users/src/hooks/index.ts',
      '@alga-psa/teams': '../packages/teams/src',
      '@alga-psa/teams/': '../packages/teams/src/',
      '@alga-psa/telephony': '../packages/telephony/src',
      '@alga-psa/telephony/': '../packages/telephony/src/',
      '@alga-psa/marketing': '../packages/marketing/src',
      '@alga-psa/marketing/': '../packages/marketing/src/',
      '@alga-psa/opportunities': '../packages/opportunities/src',
      '@alga-psa/opportunities/': '../packages/opportunities/src/',
      '@alga-psa/tenancy': '../packages/tenancy/src',
      '@alga-psa/tenancy/': '../packages/tenancy/src/',
      '@alga-psa/conversations': '../packages/conversations/src',
      '@alga-psa/conversations/': '../packages/conversations/src/',
      '@alga-psa/co-managed': '../packages/co-managed/src',
      '@alga-psa/co-managed/': '../packages/co-managed/src/',
      '@alga-psa/event-schemas': '../packages/event-schemas/src',
      '@alga-psa/event-schemas/': '../packages/event-schemas/src/',
      // Leaf horizontal packages (resolve to source during local dev)
      '@alga-psa/types': '../packages/types/src',
      '@alga-psa/types/': '../packages/types/src/',
      ...coreSourceAliases,
      '@alga-psa/core/': '../packages/core/src/',
      '@alga-psa/validation': '../packages/validation/src',
      '@alga-psa/validation/': '../packages/validation/src/',
      '@alga-psa/predicates': '../packages/predicates/src',
      '@alga-psa/predicates/': '../packages/predicates/src/',
      '@alga-psa/formatting': '../packages/formatting/src',
      '@alga-psa/formatting/': '../packages/formatting/src/',
      '@alga-psa/forms': '../packages/forms/src',
      '@alga-psa/forms/': '../packages/forms/src/',
      '@alga-psa/agent-tooling': '../packages/agent-tooling/src',
      '@alga-psa/agent-tooling/': '../packages/agent-tooling/src/',
      // Documents package
      '@alga-psa/documents': '../packages/documents/src',
      '@alga-psa/documents/': '../packages/documents/src/',
      '@alga-psa/documents/storage/StorageService': '../packages/documents/src/storage/StorageService.ts',
      '@alga-psa/documents/actions': '../packages/documents/src/actions/index.ts',
      // Reference data package
      '@alga-psa/reference-data': '../packages/reference-data/src',
      '@alga-psa/reference-data/': '../packages/reference-data/src/',
      '@alga-psa/reference-data/actions': '../packages/reference-data/src/actions/index.ts',
      '@alga-psa/reference-data/components': '../packages/reference-data/src/components/index.ts',
      // Assets package
      '@alga-psa/assets': '../packages/assets/src',
      '@alga-psa/assets/': '../packages/assets/src/',
      '@alga-psa/assets/actions': '../packages/assets/src/actions/index.ts',
      '@alga-psa/assets/components': '../packages/assets/src/components/index.ts',
      // MSP Composition package
      '@alga-psa/msp-composition': '../packages/msp-composition/src',
      '@alga-psa/msp-composition/': '../packages/msp-composition/src/',
      // Billing package
      '@alga-psa/billing': '../packages/billing/src',
      '@alga-psa/billing/': '../packages/billing/src/',
      '@alga-psa/billing/actions': '../packages/billing/src/actions/index.ts',
      '@alga-psa/billing/components': '../packages/billing/src/components/index.ts',
      '@alga-psa/billing/models': '../packages/billing/src/models/index.ts',
      '@alga-psa/billing/services': '../packages/billing/src/services/index.ts',
      // Inventory package
      '@alga-psa/inventory': '../packages/inventory/src',
      '@alga-psa/inventory/': '../packages/inventory/src/',
      '@alga-psa/inventory/actions': '../packages/inventory/src/actions/index.ts',
      '@alga-psa/inventory/components': '../packages/inventory/src/components/index.ts',
      '@alga-psa/inventory/lib': '../packages/inventory/src/lib/index.ts',
      // Projects package
      '@alga-psa/projects': '../packages/projects/src',
      '@alga-psa/projects/': '../packages/projects/src/',
      '@alga-psa/projects/actions': '../packages/projects/src/actions/index.ts',
      '@alga-psa/projects/components': '../packages/projects/src/components/index.ts',
      // DB package (use source files for Turbopack dev/HMR)
      '@alga-psa/db': '../packages/db/src/index.ts',
      '@alga-psa/db/admin': '../packages/db/src/lib/admin.ts',
      '@alga-psa/db/connection': '../packages/db/src/lib/connection.ts',
      '@alga-psa/db/tenant': '../packages/db/src/lib/tenant.ts',
      '@alga-psa/db/models': '../packages/db/src/models/index.ts',
      '@alga-psa/db/models/user': '../packages/db/src/models/user.ts',
      '@alga-psa/db/models/userPreferences': '../packages/db/src/models/userPreferences.ts',
      '@alga-psa/db/models/tenant': '../packages/db/src/models/tenant.ts',
      '@alga-psa/db/models/UserSession': '../packages/db/src/models/UserSession.ts',
      // Surveys package
      '@alga-psa/list-views': '../packages/list-views/src',
      '@alga-psa/list-views/': '../packages/list-views/src/',
      '@alga-psa/list-views/actions': '../packages/list-views/src/actions/index.ts',
      '@alga-psa/list-views/components': '../packages/list-views/src/components/index.ts',
      '@alga-psa/list-views/hooks': '../packages/list-views/src/hooks/index.ts',
      '@alga-psa/surveys': '../packages/surveys/src',
      '@alga-psa/surveys/': '../packages/surveys/src/',
      '@alga-psa/surveys/actions': '../packages/surveys/src/actions/index.ts',
      '@alga-psa/surveys/actions/surveyResponseActions': '../packages/surveys/src/actions/surveyResponseActions.ts',
      '@alga-psa/surveys/actions/surveyTokenService': '../packages/surveys/src/actions/surveyTokenService.ts',
      '@alga-psa/surveys/components': '../packages/surveys/src/components/index.ts',
      '@alga-psa/surveys/components/public/SurveyResponsePage': '../packages/surveys/src/components/public/SurveyResponsePage.tsx',
      // Client Portal package
      '@alga-psa/client-portal': '../packages/client-portal/src',
      '@alga-psa/client-portal/': '../packages/client-portal/src/',
      '@alga-psa/client-portal/actions': '../packages/client-portal/src/actions/index.ts',
      '@alga-psa/client-portal/components': '../packages/client-portal/src/components/index.ts',
      // Portal shared package
      '@alga-psa/portal-shared': '../packages/portal-shared/src',
      '@alga-psa/portal-shared/': '../packages/portal-shared/src/',
      '@alga-psa/portal-shared/actions': '../packages/portal-shared/src/actions/index.ts',
      '@alga-psa/portal-shared/types': '../packages/portal-shared/src/types/index.ts',
      '@/empty': isEE ? '../ee/server/src' : '../packages/ee/src',
      '@/empty/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      '@ee': isEE ? '../ee/server/src' : '../packages/ee/src',
      '@ee/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      '@enterprise': isEE ? '../ee/server/src' : '../packages/ee/src',
      '@enterprise/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      'ee/server/src': isEE ? '../ee/server/src' : '../packages/ee/src',
      'ee/server/src/': isEE ? '../ee/server/src/' : '../packages/ee/src/',
      // Native DB drivers not used
      'better-sqlite3': emptyShim,
      'sqlite3': emptyShim,
      'mysql': emptyShim,
      'mysql2': emptyShim,
      'oracledb': emptyShim,
      'tedious': emptyShim,
      // Node.js-only modules that shouldn't be bundled for client
      'node-vault': emptyShim,
      'postman-request': emptyShim,
      // Optional ffmpeg dependencies
      'ffmpeg-static': emptyShim,
      'ffprobe-static': emptyShim,
      'ffprobe-static/package.json': '../packages/ee/src/shims/ffprobe-package.json',
      'ffmpeg-static/package.json': '../packages/ee/src/shims/ffprobe-package.json',
      // sharp tries to conditionally require these optional packages; webpack can't statically resolve them
      '@img/sharp-libvips-dev/include': emptyShim,
      '@img/sharp-libvips-dev/cplusplus': emptyShim,
      '@img/sharp-wasm32/versions': emptyShim,
      // Knex dialect modules we don't use; alias directly to avoid cascading requires
      'knex/lib/dialects/sqlite3': emptyShim,
      'knex/lib/dialects/sqlite3/index.js': emptyShim,
      'knex/lib/dialects/mysql': emptyShim,
      'knex/lib/dialects/mysql/index.js': emptyShim,
      'knex/lib/dialects/mysql2': emptyShim,
      'knex/lib/dialects/mysql2/index.js': emptyShim,
      'knex/lib/dialects/mssql': emptyShim,
      'knex/lib/dialects/mssql/index.js': emptyShim,
      'knex/lib/dialects/oracledb': emptyShim,
      'knex/lib/dialects/oracledb/index.js': emptyShim,
      'knex/lib/dialects/oracledb/utils.js': emptyShim,

      // Ensure Yjs resolves to a single ESM entrypoint to avoid "Yjs was already imported" warnings
      // caused by mixing CJS + ESM Yjs bundles in the same runtime.
      'yjs': '../node_modules/yjs/dist/yjs.mjs',
      'yjs/dist/yjs.cjs': '../node_modules/yjs/dist/yjs.mjs',

      // Product feature aliasing - point stable import paths to OSS or EE implementations
      '@product/extensions/entry': isEE
        ? '@product/extensions/ee/entry'
        : '@product/extensions/oss/entry',
      '@product/settings-extensions/entry': isEE
        ? '@product/settings-extensions/ee/entry'
        : '@product/settings-extensions/oss/entry',
      '@product/chat/entry': isEE
        ? '@product/chat/ee/entry'
        : '@product/chat/oss/entry',
      '@product/mcp/entry': isEE
        ? '@product/mcp/ee/entry'
        : '@product/mcp/oss/entry',
      '@product/ext-proxy/handler': isEE
        ? '@product/ext-proxy/ee/handler'
        : '@product/ext-proxy/oss/handler',
      '@alga-psa/integrations/email/providers/entry': isEE
        ? '@alga-psa/integrations/email/providers/ee/entry'
        : '@alga-psa/integrations/email/providers/oss/entry',
      '@alga-psa/integrations/email/settings/entry': isEE
        ? '@alga-psa/integrations/email/settings/ee/entry'
        : '@alga-psa/integrations/email/settings/oss/entry',
      '@alga-psa/integrations/email/domains/entry': isEE
        ? '@alga-psa/integrations/email/domains/ee/entry'
        : '@alga-psa/integrations/email/domains/oss/entry',
      '@alga-psa/integrations/entra/components/entry': isEE
        ? '../packages/integrations/src/entra/components/ee/entry'
        : '../packages/integrations/src/entra/components/oss/entry',
      '@alga-psa/integrations/entra/routes/entry': isEE
        ? '../packages/integrations/src/entra/routes/ee/entry'
        : '../packages/integrations/src/entra/routes/oss/entry',
      '@alga-psa/workflows/entry': isEE
        ? '../ee/server/src/workflows/entry'
        : '../packages/ee/src/workflows/entry',
      // Create-workflow-from-ticket seam (EE-only source; CE resolves to a disabled stub).
      '@alga-psa/workflows/ticket-actions': isEE
        ? '../ee/server/src/workflows/createFromTicket/entry'
        : '../packages/ee/src/workflows/createFromTicket/entry',
      // user-activities workflow-task seam (EE-only source). CE resolves to stubs; EE to
      // the real implementations. Keeps the base user-activities package free of @alga-psa/workflows.
      '@alga-psa/user-activities/server/workflow-tasks': isEE
        ? '../ee/server/src/user-activities/workflowTasks.server'
        : '../packages/user-activities/src/server/workflow-tasks',
      '@alga-psa/user-activities/server/workflow-task-actions': isEE
        ? '../ee/server/src/user-activities/workflowTaskActions.server'
        : '../packages/user-activities/src/server/workflow-task-actions',
      '@alga-psa/user-activities/client/workflow-tasks': isEE
        ? '../ee/server/src/user-activities/workflowTasks.client'
        : '../packages/user-activities/src/client/workflow-tasks',
      '@alga-psa/user-activities': '../packages/user-activities/src',
      '@alga-psa/user-activities/': '../packages/user-activities/src/',
      '@product/billing/entry': isEE
        ? '@product/billing/ee/entry'
        : '@product/billing/oss/entry',
      '@product/auth-ee/entry': isEE
        ? '@product/auth-ee/ee/entry'
        : '@product/auth-ee/oss/entry',
      '@product/extension-actions': isEE
        ? '@product/extension-actions/ee'
        : '@product/extension-actions/oss',
      '@product/extension-actions/entry': isEE
        ? '@product/extension-actions/ee/entry'
        : '@product/extension-actions/oss/entry',
      '@product/extension-initialization/entry': isEE
        ? '@product/extension-initialization/ee/entry'
        : '@product/extension-initialization/oss/entry',
      // Map stable specifiers to relative sources so Turbopack can resolve them
      '@alga-psa/product-extension-initialization': isEE
        ? '../ee/server/src/lib/extensions/initialize'
        : '../packages/product-extension-initialization/oss/entry',
      '@alga-psa/product-extension-actions': isEE
        ? '../packages/product-extension-actions/ee/entry'
        : '../packages/product-extension-actions/oss/entry',
    },
  },
  reactStrictMode: false, // Disabled to prevent double rendering in development
  // Skip TS at build time — `tsc --noEmit` runs separately as `npm run typecheck`.
  // Next 16 dropped the in-config `eslint` knob; lint is now run via `npm run lint`
  // outside the build, so no equivalent setting needed.
  typescript: { ignoreBuildErrors: true },
  transpilePackages: [
    ...(isEE ? ['@alga-psa/ee-email-conversations'] : []),
    '@blocknote/core',
    '@blocknote/react',
    '@blocknote/mantine',
    '@emoji-mart/data',
    '@alga-psa/ui',
    '@alga-psa/scheduling',
    '@alga-psa/agent-tooling',
    '@alga-psa/users',
    '@alga-psa/email',
    '@alga-psa/teams',
    '@alga-psa/tenancy',
    '@alga-psa/co-managed',
    '@alga-psa/conversations',
    '@alga-psa/integrations',
    '@alga-psa/client-portal',
    '@alga-psa/portal-shared',
    '@alga-psa/documents',
    '@alga-psa/reference-data',
    '@alga-psa/billing',
    '@alga-psa/inventory',
    '@alga-psa/msp-composition',
    '@alga-psa/user-composition',
    '@alga-psa/user-activities',
    '@alga-psa/projects',
    '@alga-psa/list-views',
    '@alga-psa/surveys',
    '@alga-psa/tickets',
    '@alga-psa/forms',
    // Product feature packages (only those needed in this app)
    '@product/extensions',
    '@product/settings-extensions',
    '@product/billing',
    '@alga-psa/workflows',
    // New aliasing packages
    '@alga-psa/product-extension-actions',
    '@alga-psa/product-auth-ee',
    '@alga-psa/product-extension-initialization'
    // Tried trimming this list to only @blocknote/* under turbopack — it
    // regressed cold builds by +21 s. transpilePackages stays as a hint
    // that turbopack actually uses for fast-path resolution.
  ],
  // Added for a PostHog proxy that no longer exists. Kept because removing it
  // would start redirecting every URL that ends in a slash.
  skipTrailingSlashRedirect: true,
  webpack: (config, { isServer, dev }) => {
    if (dev && isServer) {
      // Named action-entry IDs embed the entire loader query. Repeating those
      // IDs for every action made the dev manifest exceed V8's string limit
      // when billing compiled. Compact IDs retain all actions and source maps.
      config.optimization = { ...config.optimization, moduleIds: 'deterministic' };
    }
    // Production cache packs reached 16 GB even with a one-day maxAge. Loading
    // and rewriting them alongside the live module graph exhausted a 16 GB CI
    // runner plus 11 GB of swap. A one-shot production compiler must release
    // modules instead of retaining a second copy for the next build. Nx still
    // caches the upstream package builds; development keeps its filesystem cache.
    if (!dev) {
      config.cache = false;
    } else {
      // Preserve Next's cache version and maxMemoryGenerations: 0, since Next
      // manages development's in-memory cache itself.
      const nextCache = typeof config.cache === 'object' && config.cache !== null ? config.cache : {};
      config.cache = {
        ...nextCache,
        type: 'filesystem',
        cacheDirectory: path.join(__dirname, 'node_modules/.cache/webpack'),
        buildDependencies: {
          ...nextCache.buildDependencies,
          config: [...new Set([...(nextCache.buildDependencies?.config ?? []), __filename])],
        },
        managedPaths: [
          path.resolve(__dirname, 'node_modules'),
          path.resolve(__dirname, '../node_modules'),
        ],
      };
    }

    // Add support for importing from ee/server/src using absolute paths
    // and ensure packages from root workspace are resolved
    const isEE = process.env.EDITION === 'ee' || process.env.EDITION === 'enterprise' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';
    console.log('[next.config] edition', isEE ? 'enterprise' : 'community', {
      cwd: process.cwd(),
      dirname: __dirname,
      LOG_MODULE_RESOLUTION: process.env.LOG_MODULE_RESOLUTION,
    });

    config.resolve ??= {};

    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      '.js': ['.ts', '.tsx', '.js', '.jsx'],
      '.mjs': ['.mts', '.mjs'],
      '.jsx': ['.tsx', '.jsx'],
    };

    config.resolve.alias = {
      ...(config.resolve.alias ?? {}),
      '@/empty': isEE
        ? path.join(__dirname, '../ee/server/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@/empty/': isEE
        ? path.join(__dirname, '../ee/server/src/')
        : path.join(__dirname, '../packages/ee/src/'),
      '@': path.join(__dirname, 'src'),
      'server/src': path.join(__dirname, 'src'), // Add explicit alias for server/src imports
      // sharp tries to conditionally require these optional packages; webpack can't statically resolve them
      '@img/sharp-libvips-dev/include': path.join(__dirname, '../packages/ee/src/shims/empty.ts'),
      '@img/sharp-libvips-dev/cplusplus': path.join(__dirname, '../packages/ee/src/shims/empty.ts'),
      '@img/sharp-wasm32/versions': path.join(__dirname, '../packages/ee/src/shims/empty.ts'),
      '@alga-psa/ui': path.join(__dirname, '../packages/ui/src'),
      // Pre-built packages: src/ for local dev, dist/ for production (USE_PREBUILT=true)
      '@alga-psa/auth': prebuiltDirAbs('auth'),
      '@alga-psa/auth/': `${prebuiltDirAbs('auth')}/`,
      '@alga-psa/notifications': prebuiltDirAbs('notifications'),
      '@alga-psa/notifications/': `${prebuiltDirAbs('notifications')}/`,
      '@alga-psa/clients': prebuiltDirAbs('clients'),
      '@alga-psa/clients/': `${prebuiltDirAbs('clients')}/`,
      '@alga-psa/types': prebuiltDirAbs('types'),
      '@alga-psa/types/': `${prebuiltDirAbs('types')}/`,
      ...coreWebpackAliases,
      '@alga-psa/core/': `${prebuiltDirAbs('core')}/`,
      '@alga-psa/validation': prebuiltDirAbs('validation'),
      '@alga-psa/validation/': `${prebuiltDirAbs('validation')}/`,
      '@alga-psa/predicates': prebuiltDirAbs('predicates'),
      '@alga-psa/predicates/': `${prebuiltDirAbs('predicates')}/`,
      '@alga-psa/formatting': prebuiltDirAbs('formatting'),
      '@alga-psa/formatting/': `${prebuiltDirAbs('formatting')}/`,
      '@alga-psa/event-schemas': prebuiltDirAbs('event-schemas'),
      '@alga-psa/event-schemas/': `${prebuiltDirAbs('event-schemas')}/`,
      '@alga-psa/sla': prebuiltDirAbs('sla'),
      '@alga-psa/sla/': `${prebuiltDirAbs('sla')}/`,
      '@alga-psa/assets': prebuiltDirAbs('assets'),
      '@alga-psa/assets/': `${prebuiltDirAbs('assets')}/`,
      '@alga-psa/tags': prebuiltDirAbs('tags'),
      '@alga-psa/tags/': `${prebuiltDirAbs('tags')}/`,
      '@alga-psa/telephony': prebuiltDirAbs('telephony'),
      '@alga-psa/telephony/': `${prebuiltDirAbs('telephony')}/`,
      '@alga-psa/marketing': prebuiltDirAbs('marketing'),
      '@alga-psa/marketing/': `${prebuiltDirAbs('marketing')}/`,
      '@alga-psa/opportunities': prebuiltDirAbs('opportunities'),
      '@alga-psa/opportunities/': `${prebuiltDirAbs('opportunities')}/`,
      // Source-transpiled packages
      '@alga-psa/scheduling': path.join(__dirname, '../packages/scheduling/src'),
      // @alga-psa/jobs + /search: source-transpiled. jobs' export names do NOT
      // mirror its src layout (./fanout -> src/lib/fanout, ./handlers/* ->
      // src/lib/handlers/*), so the lib/ subpaths need explicit overrides
      // webpack resolve.alias is FIRST-match, so the bare '@alga-psa/jobs' MUST be
      // exact ('$') — otherwise it swallows every subpath (e.g. '@alga-psa/jobs/fanout'
      // -> src/fanout, which doesn't exist, instead of src/lib/fanout) and never falls
      // through to the specific alias. Mirror subpaths (actions/components) and the
      // non-mirror lib/* subpaths are listed explicitly. search mirrors src (flat),
      // so its bare prefix resolves fine.
      '@alga-psa/jobs$': path.join(__dirname, '../packages/jobs/src'),
      '@alga-psa/jobs/actions': path.join(__dirname, '../packages/jobs/src/actions'),
      '@alga-psa/jobs/components': path.join(__dirname, '../packages/jobs/src/components'),
      '@alga-psa/jobs/fanout': path.join(__dirname, '../packages/jobs/src/lib/fanout'),
      '@alga-psa/jobs/lib/jobDescriptors': path.join(__dirname, '../packages/jobs/src/lib/jobDescriptors.ts'),
      '@alga-psa/jobs/runner': path.join(__dirname, '../packages/jobs/src/lib/jobRunnerAccessor.ts'),
      '@alga-psa/jobs/scheduler': path.join(__dirname, '../packages/jobs/src/lib/jobSchedulerAccessor.ts'),
      '@alga-psa/jobs/handlers': path.join(__dirname, '../packages/jobs/src/lib/handlers'),
      '@alga-psa/jobs/handler-utils': path.join(__dirname, '../packages/jobs/src/lib/handler-utils'),
      '@alga-psa/jobs/runners': path.join(__dirname, '../packages/jobs/src/lib/jobs/runners'),
      '@alga-psa/search': path.join(__dirname, '../packages/search/src'),
      // @alga-psa/forms is pure TS (schema, visibility, validation, appearance);
      // source-transpiled so it needs no prebuilt dist.
      '@alga-psa/forms': path.join(__dirname, '../packages/forms/src'),
      '@alga-psa/forms/': `${path.join(__dirname, '../packages/forms/src')}/`,
      '@alga-psa/agent-tooling': path.join(__dirname, '../packages/agent-tooling/src'),
      '@alga-psa/agent-tooling/': `${path.join(__dirname, '../packages/agent-tooling/src')}/`,
      '@alga-psa/ee-calendar': path.join(__dirname, '../ee/packages/calendar/src'),
      '@alga-psa/ee-microsoft-teams': isEE
        ? path.join(__dirname, '../ee/packages/microsoft-teams/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-threecx': isEE
        ? path.join(__dirname, '../ee/packages/threecx/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-avalara': isEE
        ? path.join(__dirname, '../ee/packages/avalara/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-salesbuildr': isEE
        ? path.join(__dirname, '../ee/packages/salesbuildr/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-zoom-phone': isEE
        ? path.join(__dirname, '../ee/packages/zoom-phone/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-yeastar': isEE
        ? path.join(__dirname, '../ee/packages/yeastar/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/users': path.join(__dirname, '../packages/users/src'),
      '@alga-psa/teams': path.join(__dirname, '../packages/teams/src'),
      '@alga-psa/list-views': path.join(__dirname, '../packages/list-views/src'),
      '@alga-psa/surveys': path.join(__dirname, '../packages/surveys/src'),
      '@alga-psa/client-portal': path.join(__dirname, '../packages/client-portal/src'),
      '@alga-psa/portal-shared': path.join(__dirname, '../packages/portal-shared/src'),
      '@ee': isEE
        ? path.join(__dirname, '../ee/server/src')
        : path.join(__dirname, '../packages/ee/src'), // Point to CE stub implementations
      '@enterprise': isEE
        ? path.join(__dirname, '../ee/server/src')
        : path.join(__dirname, '../packages/ee/src'), // Point to CE stub implementations
      // Also map deep EE paths used without the @ee alias to CE stubs
      // This ensures CE builds don't fail when code references ee/server/src directly
      'ee/server/src': isEE
        ? path.join(__dirname, '../ee/server/src')
        : path.join(__dirname, '../packages/ee/src'),

      // Feature swap aliases for Webpack (point directly to ts/tsx files)
      '@product/extensions/entry': (() => {
        const eePath = path.join(__dirname, '../packages/product-extensions/ee/entry.tsx');
        const ossPath = path.join(__dirname, '../packages/product-extensions/oss/entry.tsx');
        const selectedPath = isEE ? eePath : ossPath;
        console.log(`[WEBPACK ALIAS DEBUG] @product/extensions/entry -> ${selectedPath} (isEE: ${isEE})`);
        return selectedPath;
      })(),
      '@product/settings-extensions/entry': (() => {
        const eePath = path.join(__dirname, '../packages/product-settings-extensions/ee/entry.tsx');
        const ossPath = path.join(__dirname, '../packages/product-settings-extensions/oss/entry.tsx');
        const selectedPath = isEE ? eePath : ossPath;
        console.log(`[WEBPACK ALIAS DEBUG] @product/settings-extensions/entry -> ${selectedPath} (isEE: ${isEE})`);
        return selectedPath;
      })(),
      // MCP seam (.ts entries). The bare specifier must be aliased here for the
      // webpack build — without it, '@product/mcp/entry' falls through to the
      // package exports field (which only lists ./ee/entry and ./oss/entry) and
      // fails to resolve. Mirrors the extensions seam above.
      '@product/mcp/entry': (() => {
        const eePath = path.join(__dirname, '../packages/product-mcp/ee/entry.ts');
        const ossPath = path.join(__dirname, '../packages/product-mcp/oss/entry.ts');
        const selectedPath = isEE ? eePath : ossPath;
        console.log(`[WEBPACK ALIAS DEBUG] @product/mcp/entry -> ${selectedPath} (isEE: ${isEE})`);
        return selectedPath;
      })(),
      // SSO provider buttons - one shared component for both editions (edition is decided at render time)
      '@alga-psa/auth/sso/entry': path.join(__dirname, '../packages/auth/src/components/SsoProviderButtons.tsx'),
      '@alga-psa/ee-stubs': isEE
        ? path.join(__dirname, '../ee/server/src')
        : path.join(__dirname, '../packages/ee/src'),
      '@alga-psa/ee-stubs/': isEE
        ? path.join(__dirname, '../ee/server/src/')
        : path.join(__dirname, '../packages/ee/src/'),
      '@alga-psa/integrations/email/providers/entry': isEE
        ? path.join(__dirname, '../packages/integrations/src/email/providers/ee/entry.tsx')
        : path.join(__dirname, '../packages/integrations/src/email/providers/oss/entry.tsx'),
      '@alga-psa/integrations/email/settings/entry': isEE
        ? path.join(__dirname, '../packages/integrations/src/email/settings/ee/entry.tsx')
        : path.join(__dirname, '../packages/integrations/src/email/settings/oss/entry.tsx'),
      '@alga-psa/integrations/email/domains/entry': isEE
        ? path.join(__dirname, '../packages/integrations/src/email/domains/ee/entry.ts')
        : path.join(__dirname, '../packages/integrations/src/email/domains/oss/entry.ts'),
      '@alga-psa/integrations/entra/components/entry': isEE
        ? path.join(__dirname, '../packages/integrations/src/entra/components/ee/entry.tsx')
        : path.join(__dirname, '../packages/integrations/src/entra/components/oss/entry.tsx'),
      '@alga-psa/integrations/entra/routes/entry': isEE
        ? path.join(__dirname, '../packages/integrations/src/entra/routes/ee/entry.ts')
        : path.join(__dirname, '../packages/integrations/src/entra/routes/oss/entry.ts'),
      '@alga-psa/workflows/entry': isEE
        ? path.join(__dirname, '../ee/server/src/workflows/entry.tsx')
        : path.join(__dirname, '../packages/ee/src/workflows/entry.tsx'),
      '@alga-psa/workflows/ticket-actions': isEE
        ? path.join(__dirname, '../ee/server/src/workflows/createFromTicket/entry.tsx')
        : path.join(__dirname, '../packages/ee/src/workflows/createFromTicket/entry.tsx'),
      // user-activities workflow-task seam (EE-only source) — CE stubs / EE impls.
      '@alga-psa/user-activities/server/workflow-tasks': isEE
        ? path.join(__dirname, '../ee/server/src/user-activities/workflowTasks.server.ts')
        : path.join(__dirname, '../packages/user-activities/src/server/workflow-tasks.ts'),
      '@alga-psa/user-activities/server/workflow-task-actions': isEE
        ? path.join(__dirname, '../ee/server/src/user-activities/workflowTaskActions.server.ts')
        : path.join(__dirname, '../packages/user-activities/src/server/workflow-task-actions.ts'),
      '@alga-psa/user-activities/client/workflow-tasks': isEE
        ? path.join(__dirname, '../ee/server/src/user-activities/workflowTasks.client.tsx')
        : path.join(__dirname, '../packages/user-activities/src/client/workflow-tasks.tsx'),
      // Base package alias (subpaths like /actions and /components resolve via prefix).
      // Must come AFTER the workflow-tasks seams so the EE seam wins for those specifiers.
      '@alga-psa/user-activities': path.join(__dirname, '../packages/user-activities/src'),
      '@product/billing/entry': isEE
        ? path.join(__dirname, '../packages/product-billing/ee/entry.tsx')
        : path.join(__dirname, '../packages/product-billing/oss/entry.tsx'),
      // Point stable specifiers to exact entry files to avoid conditional exports in package index
      '@alga-psa/product-extension-initialization': isEE
        ? path.join(__dirname, '../ee/server/src/lib/extensions/initialize.ts')
        : path.join(__dirname, '../packages/product-extension-initialization/oss/entry.ts'),
      '@alga-psa/product-extension-actions': isEE
        ? path.join(__dirname, '../packages/product-extension-actions/ee/entry.ts')
        : path.join(__dirname, '../packages/product-extension-actions/oss/entry.ts'),
      '@alga-psa/product-auth-ee': path.join(__dirname, '../packages/product-auth-ee'),
    };

    const resolveModules = config.resolve.modules ?? ['node_modules'];
    config.resolve.modules = [...resolveModules, path.join(__dirname, '../node_modules')];

    config.resolve.fallback = {
      ...(config.resolve.fallback ?? {}),
      querystring: require.resolve('querystring-es3'),
    };

    // In EE mode, also alias the absolute CE-stub path prefix to the EE source root.
    if (isEE) {
      const cePackagesEeAbs = path.join(__dirname, '../packages/ee/src');
      const eeSrcAbs = path.join(__dirname, '../ee/server/src');
      config.resolve.alias[cePackagesEeAbs] = eeSrcAbs;

      const pkgSettingsEntry = path.join(__dirname, '../packages/product-settings-extensions/entry.ts');
      const pkgSettingsEntryIndex = path.join(__dirname, '../packages/product-settings-extensions/entry.tsx');
      const pkgSettingsEeEntry = path.join(__dirname, '../packages/product-settings-extensions/ee/entry.tsx');
      config.resolve.alias[pkgSettingsEntry] = pkgSettingsEeEntry;
      config.resolve.alias[pkgSettingsEntryIndex] = pkgSettingsEeEntry;

      const pkgExtensionsEntry = path.join(__dirname, '../packages/product-extensions/entry.ts');
      const pkgExtensionsEntryIndex = path.join(__dirname, '../packages/product-extensions/entry.tsx');
      const pkgExtensionsEeEntry = path.join(__dirname, '../packages/product-extensions/ee/entry.tsx');
      config.resolve.alias[pkgExtensionsEntry] = pkgExtensionsEeEntry;
      config.resolve.alias[pkgExtensionsEntryIndex] = pkgExtensionsEeEntry;

      const pkgChatEntry = path.join(__dirname, '../packages/product-chat/entry.ts');
      const pkgChatEntryIndex = path.join(__dirname, '../packages/product-chat/entry.tsx');
      const pkgChatEeEntry = path.join(__dirname, '../packages/product-chat/ee/entry.tsx');
      config.resolve.alias[pkgChatEntry] = pkgChatEeEntry;
      config.resolve.alias[pkgChatEntryIndex] = pkgChatEeEntry;

      const pkgMcpEntry = path.join(__dirname, '../packages/product-mcp/entry.ts');
      const pkgMcpEeEntry = path.join(__dirname, '../packages/product-mcp/ee/entry.ts');
      config.resolve.alias[pkgMcpEntry] = pkgMcpEeEntry;

      const pkgServicePrincipalsEntry = path.join(__dirname, '../packages/product-service-principals/entry.ts');
      const pkgServicePrincipalsEeEntry = path.join(__dirname, '../packages/product-service-principals/ee/entry.ts');
      config.resolve.alias[pkgServicePrincipalsEntry] = pkgServicePrincipalsEeEntry;

      const pkgEmailDomainsEntry = path.join(__dirname, '../packages/integrations/src/email/domains/entry.ts');
      const pkgEmailDomainsEeEntry = path.join(__dirname, '../packages/integrations/src/email/domains/ee/entry.ts');
      config.resolve.alias[pkgEmailDomainsEntry] = pkgEmailDomainsEeEntry;

      aliasEeEntryVariants(config.resolve.alias, [
        {
          to: pkgExtensionsEeEntry,
          fromCandidates: [
            path.join(__dirname, '../packages/product-extensions/oss/entry.ts'),
            path.join(__dirname, '../packages/product-extensions/oss/entry.tsx'),
          ],
        },
        {
          to: pkgSettingsEeEntry,
          fromCandidates: [
            path.join(__dirname, '../packages/product-settings-extensions/oss/entry.ts'),
            path.join(__dirname, '../packages/product-settings-extensions/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/integrations/src/email/providers/ee/entry.tsx'),
          fromCandidates: [
            path.join(__dirname, '../packages/integrations/src/email/providers/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/email/providers/oss/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/email/providers/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/integrations/src/email/settings/ee/entry.tsx'),
          fromCandidates: [
            path.join(__dirname, '../packages/integrations/src/email/settings/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/email/settings/oss/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/email/settings/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/integrations/src/email/domains/ee/entry.ts'),
          fromCandidates: [
            path.join(__dirname, '../packages/integrations/src/email/domains/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/email/domains/oss/entry.ts'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/integrations/src/entra/components/ee/entry.tsx'),
          fromCandidates: [
            path.join(__dirname, '../packages/integrations/src/entra/components/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/entra/components/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/integrations/src/entra/routes/ee/entry.ts'),
          fromCandidates: [
            path.join(__dirname, '../packages/integrations/src/entra/routes/entry.ts'),
            path.join(__dirname, '../packages/integrations/src/entra/routes/oss/entry.ts'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/product-billing/ee/entry.tsx'),
          fromCandidates: [
            path.join(__dirname, '../packages/product-billing/entry.ts'),
            path.join(__dirname, '../packages/product-billing/entry.tsx'),
            path.join(__dirname, '../packages/product-billing/oss/entry.ts'),
            path.join(__dirname, '../packages/product-billing/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/product-chat/ee/entry.tsx'),
          fromCandidates: [
            path.join(__dirname, '../packages/product-chat/entry.ts'),
            path.join(__dirname, '../packages/product-chat/entry.tsx'),
            path.join(__dirname, '../packages/product-chat/oss/entry.ts'),
            path.join(__dirname, '../packages/product-chat/oss/entry.tsx'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/product-extension-actions/ee/entry.ts'),
          fromCandidates: [
            path.join(__dirname, '../packages/product-extension-actions/entry.ts'),
            path.join(__dirname, '../packages/product-extension-actions/oss/entry.ts'),
          ],
        },
        {
          to: path.join(__dirname, '../packages/product-extension-initialization/ee/entry.ts'),
          fromCandidates: [
            path.join(__dirname, '../packages/product-extension-initialization/entry.ts'),
            path.join(__dirname, '../packages/product-extension-initialization/oss/entry.ts'),
          ],
        },
      ]);
    }

    console.log('[next.config] aliases', {
      at: __dirname,
      '@': config.resolve.alias['@'],
      '@ee': config.resolve.alias['@ee'],
      '@enterprise': config.resolve.alias['@enterprise'],
      'ee/server/src': config.resolve.alias['ee/server/src'],
      cePackagesEeAbs: isEE ? path.join(__dirname, '../packages/ee/src') : undefined,
      eeSrcAbs: isEE ? path.join(__dirname, '../ee/server/src') : undefined,
    });

    config.plugins = config.plugins || [];
    config.plugins.push(new LogModuleResolutionPlugin());
    config.plugins.push(new EditionBuildDiagnosticsPlugin());

    // Exclude database dialects we don't use and heavy dev dependencies
    config.externals = [
      ...config.externals || [],
      'oracledb',
      'mysql',
      'mysql2',
      'sqlite3',
      'better-sqlite3',
      'tedious'
    ];

    // Externalize ts-morph for both client and server to prevent bundling issues
    // ts-morph is a huge library that shouldn't be bundled
    config.externals.push('ts-morph');

    // Externalize optional ffmpeg dependencies
    // These are optional runtime dependencies that may not be installed
    config.externals.push('ffmpeg-static');
    config.externals.push('ffprobe-static');

    // Externalize expo-server-sdk for server builds.
    // The SDK uses require('../package.json') internally which breaks when bundled.
    if (isServer) {
      config.externals.push('expo-server-sdk');
    }

    // Externalize sharp for server builds to avoid bundling native dependencies.
    // sharp (and its optional @img/* helpers) should be resolved at runtime by Node.
    if (isServer) {
      config.externals.push('sharp');
    } else if (webpack) {
      // For client builds, make sure any accidental sharp import is replaced with an empty shim.
      config.resolve.alias = {
        ...config.resolve.alias,
        sharp: emptyShim,
      };
    }

    // sharp conditionally requires these optional packages; webpack can't statically resolve them
    // and we don't want missing-module failures during compilation.
    if (webpack) {
      config.plugins.push(
        new webpack.IgnorePlugin({ resourceRegExp: /^@img\/sharp-libvips-dev\/(include|cplusplus)$/ })
      );
      config.plugins.push(
        new webpack.IgnorePlugin({ resourceRegExp: /^@img\/sharp-wasm32\/versions$/ })
      );
    }

    // Replace Node.js-only modules with empty shims for client builds
    // These modules use Node.js built-ins like 'tls', 'net', etc. that don't exist in the browser
    if (!isServer && webpack) {
      config.resolve.alias = {
        ...config.resolve.alias,
        'node-vault': emptyShim,
        'postman-request': emptyShim,
      };
    }

    // Rule to handle .wasm files as assets
    config.module.rules.push({
      test: /\.wasm$/,
      type: 'asset/resource',
      generator: {
        filename: 'static/wasm/[name].[hash][ext]',
      },
    });

    // Ensure .mjs files in node_modules are treated as JS auto (handles import.meta)
    config.module.rules.push({
      test: /\.mjs$/,
      include: /node_modules/,
      type: 'javascript/auto',
      resolve: {
        fullySpecified: false, // Needed for some packages that omit extensions
      },
    });

    // Exclude flow components CSS files to prevent autoprefixer issues during build
    config.module.rules.push({
      test: /\.module\.css$/,
      include: path.resolve(__dirname, '../ee/server/src/components/flow'),
      use: 'null-loader',
    });

    // Enable WebAssembly experiments (temporarily disabled for debugging)
    // config.experiments = {
    //   ...config.experiments,
    //   asyncWebAssembly: true,
    //   // layers: true, // Might be needed depending on the setup
    // };

    // If running on serverless target, ensure wasm files are copied
    if (!isServer) {
      config.output.webassemblyModuleFilename = 'static/wasm/[modulehash].wasm';
    } else {
      config.output.webassemblyModuleFilename = '../static/wasm/[modulehash].wasm';

      // Copy the AssemblyScript source files needed at runtime for standard template sync
      // config.plugins.push(
      //   new CopyPlugin({
      //     patterns: [
      //       {
      //         from: path.resolve(__dirname, 'src/invoice-templates/assemblyscript'),
      //         // Copy to a location relative to the server build output (.next/server/)
      //         // so that path.resolve(process.cwd(), 'src/...') works at runtime
      //         to: path.resolve(config.output.path, 'src/invoice-templates/assemblyscript'),
      //         // Filter to only include necessary files if needed, but copying the whole dir is simpler
      //         // filter: async (resourcePath) => resourcePath.endsWith('.ts') || resourcePath.includes('/standard/'),
      //         globOptions: {
      //           ignore: [
      //             // Ignore temporary or build artifact directories if they exist within
      //             '**/temp_compile/**',
      //             '**/node_modules/**',
      //             '**/*.wasm', // Don't copy wasm files this way
      //             '**/*.js', // Don't copy compiled JS
      //             '**/package.json',
      //             '**/tsconfig.json',
      //           ],
      //         },
      //       },
      //     ],
      //   })
      // );
    }

    // In CE builds, replace any deep import of the EE S3 provider with the CE stub.
    // This also catches relative paths like ../../../ee/server/src/lib/storage/providers/S3StorageProvider
    // and @ee alias imports like @ee/lib/storage/providers/S3StorageProvider
    if (!isEE) {
      if (!webpack) {
        console.warn('[next.config] Skipping CE S3 storage provider replacement because webpack is unavailable in the current runtime.');
      } else {
        config.plugins = config.plugins || [];
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(
            // Removed (.*) prefix - was causing catastrophic backtracking on large strings
            /(ee[\\\/]server[\\\/]src[\\\/]|@ee[\\\/])lib[\\\/]storage[\\\/]providers[\\\/]S3StorageProvider(\.[jt]s)?$/,
            path.join(__dirname, '../packages/ee/src/lib/storage/providers/S3StorageProvider')
          )
        );
        // The MCP seam has no tsconfig `paths` entry (unlike chat/extensions),
        // so in CE the bare `@product/mcp/entry` specifier falls through to the
        // package `exports` and lands on ./ee/entry (the EE impl, which imports
        // @ee/lib/mcp/* with no CE stub) — beating resolve.alias. Force it to the
        // CE stub before resolution so no EE governance code enters the CE build.
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(
            /^@product[\\\/]mcp[\\\/]entry$/,
            path.join(__dirname, '../packages/product-mcp/oss/entry.ts')
          )
        );
        // Same CE force for the service-principal seam (no EE source in CE).
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(
            /^@product[\\\/]service-principals[\\\/]entry$/,
            path.join(__dirname, '../packages/product-service-principals/oss/entry.ts')
          )
        );
      }
    }

    // In enterprise builds, remap CE-stub absolute paths to their EE equivalents.
    if (isEE) {
      if (!webpack) {
        console.warn('[next.config] Skipping EE empty-stub replacement plugin because webpack is unavailable in the current runtime.');
      } else {
        const cePackagesEePrefix = path.join(__dirname, '../packages/ee/src') + path.sep;
        const cePackagesEeRegex = new RegExp(cePackagesEePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const eeSrcRoot = path.join(__dirname, '../ee/server/src') + path.sep;
        const workflowsEeEntry = path.join(__dirname, '../ee/server/src/workflows/entry.tsx');
        const workflowsCreateFromTicketEeEntry = path.join(__dirname, '../ee/server/src/workflows/createFromTicket/entry.tsx');
        const userActivitiesWorkflowTasksServerEe = path.join(__dirname, '../ee/server/src/user-activities/workflowTasks.server.ts');
        const userActivitiesWorkflowTaskActionsServerEe = path.join(__dirname, '../ee/server/src/user-activities/workflowTaskActions.server.ts');
        const userActivitiesWorkflowTasksClientEe = path.join(__dirname, '../ee/server/src/user-activities/workflowTasks.client.tsx');
        config.plugins = config.plugins || [];
        // Force the MCP seam to the EE implementation before resolution, so the
        // tsconfig `paths` CE default (@product/mcp/entry -> oss) can't win via
        // JsConfigPathsPlugin and produce a hybrid EE build. Mirrors the CE force.
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(
            /^@product[\\\/]mcp[\\\/]entry$/,
            path.join(__dirname, '../packages/product-mcp/ee/entry.ts')
          )
        );
        config.plugins.push(
          new webpack.NormalModuleReplacementPlugin(
            /^@product[\\\/]service-principals[\\\/]entry$/,
            path.join(__dirname, '../packages/product-service-principals/ee/entry.ts')
          )
        );
        config.plugins.push(new webpack.NormalModuleReplacementPlugin(/.*/, (resource) => {
          try {
            const req = resource.request || '';
            // Next.js adds a JsConfigPathsPlugin based on tsconfig "paths".
            // If the workflows entry specifier gets resolved via tsconfig `paths` before webpack aliasing, an enterprise build
            // can accidentally bundle the CE/OSS workflow stub UI ("hybrid" build).
            //
            // Force consistency by rewriting the workflows entry specifier to the canonical EE source file *before* resolution.
            if (req === '@alga-psa/workflows/entry') {
              resource.request = workflowsEeEntry;
              return;
            }
            if (req === '@alga-psa/workflows/ticket-actions') {
              resource.request = workflowsCreateFromTicketEeEntry;
              return;
            }
            // user-activities workflow-task seam: it's a real package export, so without
            // this an EE build could resolve it to the in-package CE default via the
            // exports map before the webpack alias wins. Force the EE implementations.
            if (req === '@alga-psa/user-activities/server/workflow-tasks') {
              resource.request = userActivitiesWorkflowTasksServerEe;
              return;
            }
            if (req === '@alga-psa/user-activities/server/workflow-task-actions') {
              resource.request = userActivitiesWorkflowTaskActionsServerEe;
              return;
            }
            if (req === '@alga-psa/user-activities/client/workflow-tasks') {
              resource.request = userActivitiesWorkflowTasksClientEe;
              return;
            }
            // IMPORTANT:
            // Next.js adds a JsConfigPathsPlugin based on tsconfig "paths".
            // Our tsconfig maps `@ee/* -> packages/ee/src/*` (CE stubs) and relies on webpack to override
            // to `ee/server/src` in EE builds.
            //
            // In practice, JsConfigPathsPlugin can resolve the stub path first when the stub file exists,
            // producing "hybrid" EE builds where some `@ee/*` imports fall back to real EE code (when no
            // stub exists), but many resolve to CE stubs (when the stub does exist).
            //
            // To force consistency, rewrite `@ee/*` specifiers to the EE source root *before* resolution.
            if (req === '@ee') {
              resource.request = eeSrcRoot.slice(0, -path.sep.length);
              return;
            }
            if (req.startsWith('@ee/')) {
              const rel = req.substring('@ee/'.length);
              const mapped = path.join(eeSrcRoot, rel);
              if (process.env.LOG_MODULE_RESOLUTION === '1') {
                console.log('[replace:EE:@ee]', { from: req, to: mapped });
              }
              resource.request = mapped;
              return;
            }
            // Prefer @enterprise imports for CE/EE separation; rewrite to EE sources in enterprise builds.
            if (req === '@enterprise') {
              resource.request = eeSrcRoot.slice(0, -path.sep.length);
              return;
            }
            if (req.startsWith('@enterprise/')) {
              const rel = req.substring('@enterprise/'.length);
              const mapped = path.join(eeSrcRoot, rel);
              if (process.env.LOG_MODULE_RESOLUTION === '1') {
                console.log('[replace:EE:@enterprise]', { from: req, to: mapped });
              }
              resource.request = mapped;
              return;
            }
            // Replace packages/ee/src paths (CE stubs from workspace packages)
            if (cePackagesEeRegex.test(req)) {
              const rel = req.substring(cePackagesEePrefix.length);
              const mapped = path.join(eeSrcRoot, rel);
              if (process.env.LOG_MODULE_RESOLUTION === '1') {
                console.log('[replace:EE:packages]', { from: req, to: mapped });
              }
              resource.request = mapped;
            }
          } catch { }
        }));
      }
    }

    // Conditionally enable verbose resolution logging for EE/CE module paths
    if (process.env.LOG_MODULE_RESOLUTION === '1') {
      config.plugins = config.plugins || [];
      config.plugins.push(new LogModuleResolutionPlugin());

      // Also tap the resolver directly to capture final resolved paths
      class LogResolverPlugin {
        apply(compiler) {
          try {
            compiler.resolverFactory.hooks.resolver.for('normal').tap('LogResolverPlugin', (resolver) => {
              resolver.hooks.resolve.tapAsync('LogResolverPlugin', (request, ctx, done) => {
                try {
                  const req = request.request || '';
                  if (req.startsWith('@ee') || req.includes('ee/server/src')) {
                    console.log('[resolver:resolve]', {
                      request: req,
                      path: request.path,
                      context: request.context?.issuer || ctx.issuer,
                    });
                  }
                } catch { }
                done();
              });
              resolver.hooks.result.tap('LogResolverPlugin', (result) => {
                try {
                  if (!result) return;
                  const resPath = result.path || '';
                  const req = result.request || '';
                  const hit = req?.startsWith?.('@ee') || req?.includes?.('ee/server/src') || resPath.includes('/ee/server/src/') || resPath.includes('/packages/ee/src/');
                  if (!hit) return;
                  console.log('[resolver:result]', {
                    request: req,
                    resolvedPath: resPath,
                    mappedTo: resPath.includes('/ee/server/src/') ? 'EE' : (resPath.includes('/packages/ee/src/') ? 'CE-stub' : 'unknown'),
                  });
                } catch { }
              });
            });
            console.log('[next.config] LogModuleResolutionPlugin enabled');
          } catch (e) {
            console.log('[next.config] Failed to enable LogResolverPlugin', e?.message);
          }
        }
      }
      config.plugins.push(new LogResolverPlugin());
    }

    return config;
  },
  // Explicitly disable production browser source maps (default but be explicit).
  // Eliminates source-map emit work for every client chunk.
  productionBrowserSourceMaps: false,
  // OAuth callback routes receive one-time credentials (authorization codes,
  // PKCE state nonces, and provider error text) on the query string. The dev
  // access-log line prints the full request URL, so suppress it for callback
  // paths; the routes' own coarse diagnostics remain. Dev-only — Next ignores
  // incoming-request logging outside the dev server.
  logging: {
    incomingRequests: {
      ignore: [/\/callback([\/?]|$)/],
    },
    // Server-function timing lines serialize the action's arguments, which for
    // several settings actions include field values users just typed. Keep the
    // timing noise off entirely. Dev-only — same scope as incomingRequests.
    serverFunctions: false,
  },
  // SWC compiler: strip console.* in production output (excluding error/warn).
  // Cuts bytes; minify pass also has less to walk.
  compiler: {
    removeConsole: { exclude: ['error', 'warn'] },
  },
  experimental: {
    agentUpgrade: 'security',
    // We alias certain EE-only modules directly into `../ee/server/src/**` (outside this Next.js app root).
    // Ensure Next is allowed to import/compile source files from outside `server/`.
    externalDir: true,
    serverActions: {
      bodySizeLimit: serverActionsBodyLimit,
    },
    // Largest request body that can pass the middleware (src/middleware.ts; its matcher covers every
    // page and API route, so this bounds every request with a body). Next buffers the body for the
    // middleware's clone, and past this size it only logs a warning and ENDS the stream (see
    // next/dist/server/body-streams.js getCloneableBody): the handler then reads a silently
    // truncated body. middleware.ts therefore answers 413 on a Content-Length over this value
    // (src/middleware/bodySizeGuard.ts), before any body is read.
    // It is not a file-size limit: the one upload limit is the storage provider's maxFileSize
    // (packages/storage/src/config/storage.ts), reached through the chunked session API, whose
    // chunks are far smaller than this. What still needs this much room is bodies that cannot
    // stream: the legacy multipart upload route (src/lib/api/services/documents/multipartCap.ts),
    // import previews, and extension bundle installs (EE extUploadProxy / ext-bundles/upload-proxy,
    // the original reason for raising it). Excluding those routes from the matcher instead would
    // also skip the API-key gate and CORS handling, so the cap stays and is not to be raised.
    // Keep equal to NEXT_PROXY_MAX_BODY_BYTES (packages/storage/src/ingest/bufferedCap.ts; pinned by test).
    proxyClientMaxBodySize: '100mb',
    // Opt-in for isolated Turbopack production-build benchmarks. Next 16.4
    // supports build filesystem caching experimentally; keep it disabled for
    // the active Webpack production path until the Turbopack trial is validated.
    ...(truthyEnv(process.env.ALGA_TURBOPACK_BUILD_CACHE)
      ? { turbopackFileSystemCacheForBuild: true }
      : {}),
    // Next build "Collecting page data" uses a worker pool sized from this value.
    // Default-capped (see buildCpus above) to bound peak memory; override with
    // NEXT_BUILD_CPUS. In large repos the uncapped default (== host CPU count)
    // OOMs in CI.
    cpus: buildCpus,
    ...(memoryBasedWorkersCount ? { memoryBasedWorkersCount: true } : {}),
    // Compile server, edge and client in separate worker processes, one after
    // another, so each compiler's module graph and in-memory webpack cache
    // (production keeps every entry: maxMemoryGenerations Infinity) is freed
    // before the next starts. Next enables this by default only when the
    // config has no custom `webpack` function, which ours has; without it all
    // three compilers stack in one process and a warm cache that a branch
    // partly invalidates pushed the EE build past CI's runner memory.
    webpackBuildWorker: true,
    // Only trace the finished server bundle concurrently. Keep the webpack
    // compilers sequential and the page-generation worker limit unchanged.
    parallelServerBuildTraces: truthyEnv(process.env.NEXT_PARALLEL_SERVER_BUILD_TRACES),
    // Intern shared source strings and avoid keeping both strings and buffers.
    webpackMemoryOptimizations: true,
    // Disable server source maps (RSC + server actions). Build-only — does
    // not affect production error traces from Sentry or similar tools.
    serverSourceMaps: false,
    // Tried optimizePackageImports (broad list, then just lucide-react) —
    // both regressed cold builds by 20 s and 480 s respectively in this
    // monorepo's webpack+SWC setup. Leaving it off.
  },
  // Externalize Node.js-only packages with native dependencies from server bundles.
  // This prevents Turbopack from bundling them with mangled names.
  serverExternalPackages: [
    'puppeteer',
    // Read off disk and injected into the headless page by previewPagination.server; never bundled.
    'pagedjs',
    'sharp',
    '@opentelemetry/sdk-node',
    '@opentelemetry/auto-instrumentations-node',
    '@opentelemetry/exporter-trace-otlp-grpc',
    '@opentelemetry/exporter-metrics-otlp-grpc',
    '@opentelemetry/sdk-metrics',
    '@opentelemetry/sdk-trace-base',
    '@opentelemetry/resources',
    '@opentelemetry/semantic-conventions',
    '@opentelemetry/api',
    'expo-server-sdk',
    // Heavy Node-only deps — runtime requires `require()`, no need to bundle.
    'knex',
    'pg',
    'pg-boss',
    'pg-pool',
    'pg-cursor',
    'pg-protocol',
    'redis',
    'ioredis',
    'stripe',
    'openai',
    '@google-cloud/aiplatform',
    '@google-cloud/vertexai',
    'handlebars',
    'jsdom',
    'monaco-editor',
    // The SDK generator transpiles with the compiler API at runtime; keep it
    // on disk so `ts.sys` can still read the default lib .d.ts files.
    'typescript',
    '@js-temporal/polyfill',
    'pdfkit',
    'sharp',
    // Round 2: more Node-only deps
    'axios',
    'dotenv',
    'jsonwebtoken',
    'rate-limiter-flexible',
    '@temporalio/client',
    '@temporalio/common',
    '@temporalio/worker',
    'winston',
    'pino',
    'parsimmon',
    'ajv',
    '@aws-sdk/client-s3',
    '@aws-sdk/client-sts',
    '@aws-sdk/credential-providers',
    'xlsx',
    'archiver',
    'unzipper',
    '@grpc/grpc-js',
    '@huggingface/inference',
    'google-auth-library',
    'googleapis',
    '@azure/identity',
    '@azure/msal-node',
    '@microsoft/microsoft-graph-client',
    // Round 3: more server-only/heavy libs
    'posthog-node',
    'bcryptjs',
    'speakeasy',
    'qrcode',
    // Barcode node (label rendering): server-only; loaded via bwip-js/node from barcode/encode.server.ts.
    'bwip-js',
    'pdf-lib',
    'pdf2pic',
    'marked',
    '@faker-js/faker',
    'moment',
    'tinycolor2',
    // Round 4 (memory campaign 2026-06-04): more server-only deps confirmed
    // imported in the app graph but not used in client components. Keeps them
    // out of the Turbopack server bundle that every static-gen worker loads.
    'nodemailer',
    'imapflow',
    // Reached from the ticket email-html route (archived .eml → display HTML);
    // a CJS Node parser with no business in a bundle.
    'mailparser',
    'express',
    'fluent-ffmpeg',
    'tar',
    'node-vault',
    '@nestjs/common',
    '@asteasolutions/zod-to-openapi',
    'formdata-node',
    '@aws-sdk/s3-request-presigner',
    'winston-daily-rotate-file',
  ],
  // Note: output: 'standalone' was removed due to static page generation issues
  generateBuildId: async () => {
    return 'build-' + Date.now();
  }
};

export default nextConfig;
