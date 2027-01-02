/**
 * Vitest setup for @alga-psa/integrations package tests.
 *
 * Mirrors the relevant parts of server/src/test/setup.ts so that the
 * pre-existing co-located tests behave the same when run from this package.
 */
import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

process.env.NEXTAUTH_SECRET ??= 'localtest-nextauth-secret';

// Add ResizeObserver polyfill (jsdom does not provide one)
(globalThis as any).ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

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

// Mock UI reflection hooks — match server/src/test/setup.ts so @alga-psa/ui
// controls keep their { id, 'data-automation-id' } attributes under jsdom.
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
  UIStateProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable identities: components hang fetch effects off `t` via useCallback,
  // so a fresh function per render causes infinite reload loops.
  const t = (_key: string, options?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
    if (typeof options === 'string') {
      return options;
    }
    const template = options?.defaultValue ?? _key;
    return template.replace(/\{\{(\w+)\}\}/g, (match, name) => {
      const value = options?.[name];
      return value === undefined || value === null ? match : String(value);
    });
  };
  const translation = { t };
  const formatters = { formatDate: (value: unknown) => String(value) };
  return { useTranslation: () => translation, useFormatters: () => formatters };
});

vi.mock('@alga-psa/auth', () => {
  const defaultUser = {
    user_id: '00000000-0000-0000-0000-000000000001',
    tenant: '00000000-0000-0000-0000-000000000001',
    roles: [],
  };

  const getCurrentUser = vi.fn().mockResolvedValue(defaultUser);
  const hasPermission = vi.fn().mockResolvedValue(true);

  const resolveTenant = async (user: any): Promise<string> => {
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

  return {
    getSession: vi.fn().mockResolvedValue(null),
    getCurrentUser,
    hasPermission,
    withAuth,
    withAuthCheck,
    withOptionalAuth,
  };
});
