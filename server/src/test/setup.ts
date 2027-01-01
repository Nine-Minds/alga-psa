import '@testing-library/jest-dom'
// Next's programmatic entrypoint installs this during app.prepare(), but the
// single-fork integration worker collects server-action modules before any app
// is prepared. Ensure those modules snapshot Node's real AsyncLocalStorage
// instead of permanently caching Next's throwing browser fallback.
import 'next/dist/server/node-environment-baseline';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';

// Native require reaches the SAME CJS instance the externalized imports use
// (a Vite-side dynamic import would load a separate copy whose cleanup list
// and config are empty).
const nativeRequire = createRequire(import.meta.url);
const loadRootRtl = (): any | null => {
  try {
    return nativeRequire(
      path.resolve(__dirname, '../../../node_modules/@testing-library/react/dist/index.js')
    );
  } catch {
    return null; // Root copy absent (deduped) — nothing to reach.
  }
};

// This setup file is shared by the unit lanes and the DB-backed ones (the
// integration/infrastructure/e2e suites have no config of their own — they run
// server/vitest.config.ts with a path filter). The per-test sweep below is unit
// hygiene only: those DB-backed suites own their fork and legitimately
// establish shared state in beforeAll — an emulator's dynamic port, a collab
// API key, a hocuspocus URL, fake timers — which a per-test unstub would wipe
// before the second test ever reads it (measured: an unscoped sweep failed
// microsoftCalendarEmulator.integration 12/12). Exempting them here leaves
// their behavior exactly as it was before this hook existed.
//
// Matched by DIRECTORY, not by filename. A `.integration.test.tsx` suffix does
// NOT mean DB-backed here: 44 files in the unit selection use it for in-process
// component tests (invoice-designer DesignCanvas/DesignerShell, i18n) that are
// precisely the jsdom suites this sweep exists to clean up. `.db.` is the one
// reliable filename signal — those suites recreate a live Postgres database
// (see the SKIP_DB_TESTS note in server/vitest.config.ts).
const DB_BACKED_SUITE =
  /(^|\/)(src\/test\/(integration|infrastructure|e2e)|__tests__\/integration)\/|\.db\.(test|spec)\.[cm]?[jt]sx?$/;
// An unknown path sweeps rather than exempts, deliberately: if testPath ever
// stops resolving, the DB-backed suites fail loudly (their beforeAll state
// disappears) instead of the unit lanes quietly losing the cleanup this card
// exists to add.
const isDbBackedSuite = (): boolean => {
  const file = expect.getState().testPath;
  return typeof file === 'string' && DB_BACKED_SUITE.test(file.replace(/\\/g, '/'));
};

// Whatever a test left running or replaced stops here. Registered BEFORE the
// render cleanup below because vitest's default hook order is a stack: the
// last afterEach registered runs first, so unmounting happens while the test's
// timers and stubs are still in place, and this hook sweeps up afterwards.
//
// vi.restoreAllMocks() is deliberately absent — see the note beside
// `restoreMocks` in server/vitest.config.ts, which also explains why the
// matching unstubEnvs/unstubGlobals options are not set there.
afterEach(() => {
  if (isDbBackedSuite()) return;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// @testing-library/react is externalized, so its module-level auto-cleanup
// afterEach registers only in the first file that imports it per fork
// (singleFork runs the whole suite in one process). Every later jsdom file
// would stack renders within itself and leak mounted trees into the files
// after it. Register cleanup here instead — setup runs per test file.
//
// The monorepo holds TWO RTL copies: server/node_modules (16.x, what this
// setup file resolves) and the hoisted root copy (14.x, what tests under
// ../packages/* resolve). cleanup() only unmounts trees tracked by its own
// copy, so clean both — otherwise package component tests stack renders
// ("Found multiple elements ...") while this hook faithfully cleans the
// copy they never used.
afterEach(async () => {
  if (typeof document === 'undefined') return;
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  loadRootRtl()?.cleanup?.();
});

// jsdom environments are REUSED across test files in this single-fork suite,
// and several tests mount via raw react-dom createRoot into document.body
// without unmounting — their leftovers surface in later files as duplicate
// rows/textboxes. Start every file with a clean body (per-file only, so
// within-file state is untouched).
beforeAll(() => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
  }
});

// Testing-library failure output prints the whole document; some suites build
// very large DOMs and a retrying waitFor re-prints them until the fork OOMs.
// Cap the dump. (An explicit env wins, so local debugging can raise it.)
process.env.DEBUG_PRINT_LIMIT = process.env.DEBUG_PRINT_LIMIT || '10000';

// configure({ testIdAttribute }) mutates GLOBAL Testing Library state and the
// suite shares one fork — reset it after every test, against both RTL copies
// (see the dual-copy note on the cleanup hook below).
afterEach(async () => {
  if (typeof document === 'undefined') return;
  const { configure } = await import('@testing-library/react');
  configure({ testIdAttribute: 'data-testid' });
  loadRootRtl()?.configure?.({ testIdAttribute: 'data-testid' });
});

// Testing Library's async utilities (waitFor/findBy*) default to a 1s timeout.
// This single fork runs ~2700 files serially with v8 coverage instrumentation,
// which stretches a render + effect settle well past 1s on CI runners — a
// legitimately-passing waitFor then times out (a flake, not a real failure).
// The scheduling/clients packages already raise this in their own setups for
// the same reason; mirror it here so package component tests under the server
// suite get the same headroom. Both RTL copies are configured (the 16.x copy
// this file resolves and the hoisted 14.x root copy package tests resolve);
// configure() merges, so the testIdAttribute reset above never clears it.
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/react');
  configure({ asyncUtilTimeout: 10_000 });
  loadRootRtl()?.configure?.({ asyncUtilTimeout: 10_000 });
}

// Edition-gated suites set EDITION / NEXT_PUBLIC_EDITION per test and not all
// restore; in the shared fork a leaked edition flips later suites' code paths
// (Temporal-vs-PgBoss SLA backend, Microsoft consumer availability, ...).
// Baseline is captured in beforeAll — AFTER the test module's top-level code —
// so files that legitimately set the edition at module scope (and restore in
// their own afterAll) keep working; per-test setters are reset every test.
// Two baselines, because the two hazards pull in opposite directions:
//  - TEST baseline (captured in beforeEach, which runs before the file's own
//    beforeEach because setup hooks register first): whatever module-scope
//    and beforeAll code established stays put, while setters that run inside
//    a test get reset between tests.
//  - FORK baseline (captured the first time this setup runs in the process):
//    restored when the file finishes, so a module-scope setter can't leak its
//    edition into every later file in the shared fork.
// Guarded vars: EDITION flips Temporal-vs-PgBoss and CE/EE dispatch; the
// base URLs feed getEmailWebhookBaseUrl and friends (a leaked
// localhost NEXTAUTH_URL makes webhook probes silently enter polling mode);
// the MICROSOFT_*_BASE_URL overrides swap Graph or the OAuth authority for an emulator —
// no test file sets those, but server/knexfile.cjs opens with
// require('dotenv').config(), so the first suite that reaches it (e.g. the
// search-backfill script) dumps the developer's whole server/.env into the
// shared fork and every later Microsoft OAuth assertion reads the emulator.
// MICROSOFT_SSO_EMULATOR_MODE is the gate those base URLs need before Microsoft
// *sign-in* follows them, so a leaked value flips the provider the same way.
// TZ shifts every date the process formats — a timezone test that sets it
// and doesn't restore turns later files' date assertions off by a day.
const GUARDED_ENV_VARS = [
  'EDITION',
  'NEXT_PUBLIC_EDITION',
  'APPLICATION_URL',
  'PUBLIC_WEBHOOK_BASE_URL',
  'NEXTAUTH_URL',
  'NEXT_PUBLIC_BASE_URL',
  'MICROSOFT_LOGIN_BASE_URL',
  'MICROSOFT_GRAPH_BASE_URL',
  'MICROSOFT_GRAPH_BETA_BASE_URL',
  'MICROSOFT_SSO_EMULATOR_MODE',
  'TZ',
] as const;
type GuardedEnvVar = (typeof GUARDED_ENV_VARS)[number];

const FORK_ENV_KEY = Symbol.for('alga.test.forkEditionBaseline');
const forkBaseline = ((globalThis as any)[FORK_ENV_KEY] ??= Object.fromEntries(
  GUARDED_ENV_VARS.map((key) => [key, process.env[key]])
)) as Partial<Record<GuardedEnvVar, string | undefined>>;

const restoreEnv = (key: GuardedEnvVar, value: string | undefined) => {
  if (process.env[key] === value) return;
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

let testEnvBaseline: Partial<Record<GuardedEnvVar, string | undefined>> = {};
beforeEach(() => {
  testEnvBaseline = Object.fromEntries(
    GUARDED_ENV_VARS.map((key) => [key, process.env[key]])
  );
});
afterAll(() => {
  for (const key of GUARDED_ENV_VARS) {
    restoreEnv(key, forkBaseline[key]);
  }
  // Per-file stubGlobal hygiene: a file that stubs a global (e.g. a gutted
  // `navigator` for clipboard tests) and never unstubs leaks it to every
  // later file in the shared fork. In-file persistence is preserved — this
  // only runs after the file's own tests finish.
  vi.unstubAllGlobals();
});
afterEach(() => {
  for (const key of GUARDED_ENV_VARS) {
    restoreEnv(key, testEnvBaseline[key]);
  }
});

// Several suites replace global fetch (vi.stubGlobal or direct assignment)
// and never restore it — in the shared fork every later file then calls a
// mock that resolves undefined ("Cannot read properties of undefined
// (reading 'json')" from real HTTP tests like the emulator smokes). Restore
// after every test to the per-file baseline (captured in beforeAll so files
// that stub fetch at module scope keep their stub through the file).
let realFetch: typeof globalThis.fetch;
beforeAll(() => {
  realFetch = globalThis.fetch;
});
afterEach(() => {
  if (globalThis.fetch !== realFetch) {
    globalThis.fetch = realFetch;
  }
});

// Node 25 ships an experimental global localStorage that shadows jsdom's and
// throws/no-ops without --localstorage-file ("setItem is not a function").
// CI's Node 20 has no such global; guard local runs with a Map-backed stub.
if (typeof window !== 'undefined') {
  let broken = false;
  try {
    broken = typeof window.localStorage?.setItem !== 'function';
    if (!broken) {
      window.localStorage.setItem('__probe__', '1');
      window.localStorage.removeItem('__probe__');
    }
  } catch {
    broken = true;
  }
  if (broken) {
    const backing = new Map<string, string>();
    const storage = {
      get length() { return backing.size; },
      clear: () => backing.clear(),
      getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
      key: (i: number) => [...backing.keys()][i] ?? null,
      removeItem: (k: string) => { backing.delete(k); },
      setItem: (k: string, v: string) => { backing.set(k, String(v)); },
    } as Storage;
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  }
}

// jsdom does not implement matchMedia; responsive components query it on
// mount. Same guarded polyfill the package-level vitest setups use.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}

// Same reused-jsdom hazard for window.location: several suites replace it with
// a plain stub (to swallow jsdom's not-implemented navigation), and an
// unrestored stub has no .search/.pathname and detaches from
// history.replaceState — whichever URL-reading test the shuffle seats behind
// it fails (roving per-seed failures: AutomaticInvoices client filter,
// DefaultLayout interrupt guard). Put the real Location back after every test.
const realLocation = typeof window === 'undefined' ? undefined : window.location;
afterEach(() => {
  if (!realLocation || window.location === realLocation) return;
  try {
    Object.defineProperty(window, 'location', {
      value: realLocation,
      writable: true,
      configurable: true,
    });
  } catch {
    // Property left non-configurable by a stub: a value swap is still allowed.
    Object.defineProperty(window, 'location', { value: realLocation });
  }
});

process.env.NEXTAUTH_SECRET ??= 'localtest-nextauth-secret';
// No default key exists in product code (F001); tests that mint tokens supply one here.
process.env.TOKEN_SECRET_KEY ||= 'localtest-token-secret-key';

// Vitest coverage (v8) uses a temp directory under the reports directory.
// Some runs can error if the temp directory is missing; ensure it exists.
try {
  mkdirSync(path.resolve(process.cwd(), 'server/coverage/.tmp'), { recursive: true });
} catch {
  // ignore
}

// Add ResizeObserver polyfill
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// jsdom does not implement IntersectionObserver either, and lazy-loading cards
// (documents' DocumentStorageCard) construct one in a mount effect. Files that
// stub their own still work: this is the value vi.unstubAllGlobals() restores.
global.IntersectionObserver = class IntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
} as unknown as typeof globalThis.IntersectionObserver;

// jsdom does not implement scrollIntoView; components (e.g. scheduling's
// AvailabilitySettings) call it inside requestAnimationFrame on selection
// changes. Unstubbed, that rAF throws asynchronously AFTER the test settles,
// and vitest reports it as an unhandled error that fails the whole run. The
// packages' own vitest setups stub it, but under this single server suite only
// this file's setup applies — and because the suite reuses one jsdom across
// files with shuffled ordering, whether some earlier file happened to define it
// was pure luck. Define it unconditionally so ordering can never expose the gap.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}

// Mock UI reflection hooks. The stubs sever registration (context/websocket)
// but must stay faithful to the real hook's rendered-DOM contract: the real
// useAutomationIdAndRegister always emits { id, 'data-automation-id' }
// (overrideId || component.id || a useId-derived fallback), and component
// tests locate elements via document.getElementById(...). Returning {}
// here silently stripped ids from every @alga-psa/ui control under the
// server suite while the packages' own vitest targets kept them.
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', async () => {
  const { useId } = await import('react');
  return {
    useAutomationIdAndRegister: (
      component: { id?: string; type?: string },
      _actionsOrShouldRegister?: unknown,
      overrideId?: string
    ) => {
      const reactId = useId();
      const finalId =
        overrideId || component?.id || `${component?.type ?? 'component'}-${reactId}`;
      return {
        automationIdProps: { id: finalId, 'data-automation-id': finalId },
        updateMetadata: vi.fn(),
        updateActions: vi.fn(),
      };
    },
  };
});

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => vi.fn(),
}));

vi.mock('@alga-psa/ui/ui-reflection/useRegisterChild', () => ({
  useRegisterChild: () => vi.fn(),
}));

vi.mock('@alga-psa/ui/ui-reflection/UIStateContext', () => ({
  useUIState: () => ({
    state: {},
    dispatch: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  }),
  UIStateProvider: ({ children }: { children: React.ReactNode }) => children,
}))

// Stable singletons: components that key a useMemo/useEffect on `t` or `i18n`
// would otherwise re-run forever (a synchronous render loop vitest's testTimeout
// cannot interrupt) because every useTranslation() call returned fresh refs.
//
// Defined via vi.hoisted: the mock factory below can fire while this file's
// const section is still evaluating (seen in CI when a jsdom environment
// re-init imported keyboard-shortcuts/display mid-setup), and plain top-level
// consts are TDZ at that point. vi.hoisted runs before any import executes,
// so the factory can never observe these uninitialized.
const i18nMocks = vi.hoisted(() => {
  const mockT = (
    _key: string,
    options?: string | { defaultValue?: string; [key: string]: unknown },
    params?: { [key: string]: unknown }
  ) => {
    // Support both call forms: t(key, {defaultValue, ...vars}) and
    // t(key, 'default string', {...vars}).
    const template = typeof options === 'string' ? options : (options?.defaultValue ?? _key);
    const vars = typeof options === 'string' ? params : options;
    return template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) => {
      const value = vars?.[name];
      return value === undefined ? match : String(value);
    });
  };
  const mockI18n = { language: 'en' };

  // Stable formatter singleton (en locale). Components key useMemo/useEffect on
  // the return value, so it must be referentially stable across renders.
  const mockFormatters = {
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) => {
      const dateObj = typeof date === 'string' ? new Date(date) : date;
      return new Intl.DateTimeFormat('en', options).format(dateObj);
    },
    // Calendar days are read in UTC, like formatCalendarDateValue.
    formatCalendarDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en', { ...options, timeZone: 'UTC' }).format(new Date(date)),
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', options).format(value),
    formatCurrency: (value: number, currency: string, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat('en', { style: 'currency', currency, ...options }).format(value),
    formatRelativeTime: (date: Date | string) => {
      const dateObj = typeof date === 'string' ? new Date(date) : date;
      const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
      const diff = dateObj.getTime() - Date.now();
      const seconds = Math.floor(diff / 1000);
      const minutes = Math.floor(seconds / 60);
      const hours = Math.floor(minutes / 60);
      const days = Math.floor(hours / 24);
      if (Math.abs(days) > 0) return rtf.format(days, 'day');
      if (Math.abs(hours) > 0) return rtf.format(hours, 'hour');
      if (Math.abs(minutes) > 0) return rtf.format(minutes, 'minute');
      return rtf.format(seconds, 'second');
    },
  };

  // formatDate has to answer to the DateFormatProvider exactly as the real hook
  // does. Digit order, separator and clock come from the tenant's COUNTRY, so a
  // stub that hands 'en' straight to Intl silently rewrites every country-format
  // assertion back to US order — a GB tenant's 13/08/2026 re-rendered as
  // 08/13/2026, with the test failing for a reason that exists only in the mock.
  // Delegating to the real formatDateValue also keeps digit width honest
  // (production pads dd/MM; bare Intl does not).
  const buildUseFormatters = async () => {
    const { formatCalendarDateValue, formatDateValue } = await import('@alga-psa/ui/lib/i18n/formatDateValue');
    const { useDateFormat } = await import('@alga-psa/ui/lib/dateFormat/useDateFormat');
    // Referential stability still matters (see mockFormatters): key the cache on
    // the resolved format object, which DateFormatProvider already memoises.
    const byFormat = new WeakMap<object, typeof mockFormatters>();

    return () => {
      const dateFormat = useDateFormat();
      let formatters = byFormat.get(dateFormat);
      if (!formatters) {
        formatters = {
          ...mockFormatters,
          formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
            formatDateValue(date, 'en', options, dateFormat),
          formatCalendarDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
            formatCalendarDateValue(date, 'en', options, dateFormat),
        };
        byFormat.set(dateFormat, formatters);
      }
      return formatters;
    };
  };

  // Imperative translate(namespace, key, options) outside a React tree
  // (SchedulingContext's provider-less fallbacks, MentionNode.renderHTML,
  // ResponseStateBadge's default `t`). Namespace is irrelevant here — same
  // defaultValue/interpolation contract as mockT.
  const mockTranslate = (
    _namespace: string,
    key: string,
    options?: { defaultValue?: string; [key: string]: unknown },
  ) => mockT(key, options);

  return {
    mockT,
    mockTranslate,
    mockI18n,
    mockUseTranslation: () => ({ t: mockT, i18n: mockI18n }),
    mockFormatters,
    buildUseFormatters,
    // Stable i18n context value used by useI18n/useOptionalI18n (locale-aware
    // shared components like DatePicker/CurrencyInput read this).
    mockI18nContext: { locale: 'en', t: mockT, i18n: mockI18n },
  };
});
vi.mock('@alga-psa/ui/lib/i18n/client', async () => ({
  useTranslation: i18nMocks.mockUseTranslation,
  useFormatters: await i18nMocks.buildUseFormatters(),
  useI18n: () => i18nMocks.mockI18nContext,
  useOptionalI18n: () => i18nMocks.mockI18nContext,
  detectClientLocale: () => 'en',
  // I18nWrapper renders this while it resolves the locale; without it every
  // test that mounts a page through the wrapper throws on the missing export.
  getBootstrapLoadingText: () => 'Loading...',
  I18nProvider: ({ children }: { children: React.ReactNode }) => children,
  translate: i18nMocks.mockTranslate,
}));

vi.mock('next/server', async () => {
  const mod = await import('./stubs/next-server');
  return mod;
});

vi.mock('server/src/app/api/auth/[...nextauth]/edge-auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}));

// The '@alga-psa/auth' facade's hasPermission is published on globalThis so that
// suites which opt in to the allow-by-default '@alga-psa/auth/rbac' mock
// (server/src/test/helpers/allowAllRbac.ts) share the very same vi.fn: a
// per-test override then applies to both specifiers. '@alga-psa/auth/rbac'
// itself is deliberately NOT mocked globally, so new denial suites hit the real
// module and cannot silently pass.
const sharedAuthMocks = vi.hoisted(() => {
  const hasPermission = vi.fn().mockResolvedValue(true);
  (globalThis as any).__algaSharedHasPermission = hasPermission;
  return { hasPermission };
});

vi.mock('@alga-psa/auth', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');

  const defaultUser = {
    user_id: '00000000-0000-0000-0000-000000000001',
    tenant: '00000000-0000-0000-0000-000000000001',
    roles: [],
  };

  // Mirrors packages/auth apiKeyUserContext: API routes wrap handlers in
  // runWithApiKeyUser and getCurrentUser() prefers the override.
  const apiKeyUserStorage = new AsyncLocalStorage<any>();
  const runWithApiKeyUser = (user: any, fn: () => Promise<any>) =>
    apiKeyUserStorage.run(user, fn);
  const getApiKeyUserOverride = () => apiKeyUserStorage.getStore();

  const getCurrentUser = vi.fn(async () => getApiKeyUserOverride() ?? defaultUser);
  const getCurrentUserWithRevocationCheck = vi.fn(async () => getApiKeyUserOverride() ?? defaultUser);
  const hasPermission = sharedAuthMocks.hasPermission;
  // Mirrors packages/auth rbac: one PermissionResult per check, in order.
  // Delegates to hasPermission so per-test permission overrides apply to both.
  const checkMultiplePermissions = vi.fn(async (user: any, checks: Array<{ resource: string; action: string }>, knex?: any) =>
    Promise.all(checks.map(async ({ resource, action }) => ({
      resource,
      action,
      granted: Boolean(await hasPermission(user, resource, action, knex)),
    }))),
  );

  const resolveTenant = async (user: any): Promise<string> => {
    try {
      const dbModule = await import('server/src/lib/db');
      const tenant = dbModule.getCurrentTenantId?.();
      if (tenant && typeof tenant === 'string') {
        return tenant;
      }
    } catch {
      // best-effort fallback for tests that do not mock db context
    }

    if (user?.tenant && typeof user.tenant === 'string') {
      return user.tenant;
    }

    return defaultUser.tenant;
  };

  const withAuth = (handler: (...args: any[]) => any) => {
    return async (...args: any[]) => {
      const user = await getCurrentUser();
      const tenant = await resolveTenant(user);
      const authUser = user ? { ...user, tenant } : { ...defaultUser, tenant };
      return handler(authUser, { tenant }, ...args);
    };
  };

  const withOptionalAuth = (handler: (...args: any[]) => any) => {
    return async (...args: any[]) => {
      const user = await getCurrentUser();
      if (!user) {
        return handler(null, null, ...args);
      }
      const tenant = await resolveTenant(user);
      return handler({ ...user, tenant }, { tenant }, ...args);
    };
  };

  const withAuthCheck = (handler: (...args: any[]) => any) => {
    return async (...args: any[]) => {
      const user = await getCurrentUser();
      const tenant = await resolveTenant(user);
      const authUser = user ? { ...user, tenant } : { ...defaultUser, tenant };
      return handler(authUser, { tenant }, ...args);
    };
  };

  // Real class, not a stub: callers narrow with `instanceof` to turn an
  // authentication rejection into a serializable action result.
  class AuthenticationError extends Error {
    constructor(message: string = 'User not authenticated') {
      super(message);
      this.name = 'AuthenticationError';
    }
  }

  // Every name that production code value-imports from '@alga-psa/auth' must
  // exist here — a missing one makes vitest throw at the import binding and
  // every API test 500s (see the runWithApiKeyUser nightly break). The
  // authGlobalMock contract test enumerates prod imports and enforces this.
  return {
    AuthenticationError,
    getSession: vi.fn().mockResolvedValue(null),
    getSessionWithRevocationCheck: vi.fn().mockResolvedValue(null),
    getCurrentUser,
    getCurrentUserWithRevocationCheck,
    hasPermission,
    checkMultiplePermissions,
    withAuth,
    withAuthCheck,
    withOptionalAuth,
    // Tests run outside a request scope, so the real helper would fall back to
    // English anyway; the identity keeps action-error payloads byte-identical.
    localizeActionError: vi.fn(async (result: any) => result),
    createMessageTranslator: vi.fn(() => async (_messageKey: string, fallback: string) => fallback),
    runWithApiKeyUser,
    getApiKeyUserOverride,
    assertActiveInternalUser: vi.fn(async () => true),
    getSessionCookieName: vi.fn(() => 'authjs.session-token'),
    getNextAuthSecret: vi.fn(async () => 'test-nextauth-secret'),
    formatRateLimitError: vi.fn(async () => 'Too many attempts. Please try again later.'),
    checkPortalInvitationLimit: vi.fn(async () => undefined),
    verifyAuthenticator: vi.fn(async () => false),
    registerAuthEmailProvider: vi.fn(),
    preCheckDeletion: vi.fn(async () => ({ canDelete: true })),
    buildSessionCookie: vi.fn(() => ({ name: 'authjs.session-token', value: 'test-session', options: {} })),
    consumePortalDomainOtt: vi.fn(async () => null),
    encodePortalSessionToken: vi.fn(async () => 'test-portal-session-token'),
    generateDeviceFingerprint: vi.fn(() => 'test-device-fingerprint'),
    getClientIp: vi.fn(() => '127.0.0.1'),
    getDeviceInfo: vi.fn(() => ({})),
    getLocationFromIp: vi.fn(async () => null),
    getSessionMaxAge: vi.fn(() => 60 * 60 * 24),
    API_KEY_LAST_USED_WRITE_INTERVAL_MS: 60_000,
    shouldTouchApiKeyLastUsed: vi.fn(() => true),
    ApiKeyService: {
      generateApiKey: vi.fn(() => 'test-api-key'),
      createApiKey: vi.fn(),
      validateApiKey: vi.fn(async () => null),
      deactivateApiKey: vi.fn(),
      expireApiKeyAfter: vi.fn(),
      listUserApiKeys: vi.fn(async () => []),
      listAllApiKeys: vi.fn(async () => []),
    },
    PasswordResetService: {
      generateSecureToken: vi.fn(() => 'test-reset-token'),
      hashToken: vi.fn((token: string) => `hashed:${token}`),
      createResetToken: vi.fn(),
      createResetTokenWithTransaction: vi.fn(),
      verifyToken: vi.fn(async () => ({ valid: false })),
      markTokenAsUsed: vi.fn(async () => false),
    },
  };
});
