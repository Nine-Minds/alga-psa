import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterAll, afterEach, vi } from 'vitest';

// Node 25 ships an experimental global localStorage that shadows jsdom's and
// throws/no-ops without --localstorage-file ("setItem is not a function").
// CI's Node has no such global; guard local runs with a Map-backed stub.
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

afterEach(() => {
  cleanup();
});

// The native ticket data source resolves each server action with a lazy import() when a mounted section first
// calls it. A file's last render can leave such a load in flight; settle it while the worker is still alive so its
// outcome (and any error a component logs) is not delivered after teardown ("Closing rpc while onUserConsoleLog
// was pending").
afterAll(async () => {
  await vi.dynamicImportSettled();
});
