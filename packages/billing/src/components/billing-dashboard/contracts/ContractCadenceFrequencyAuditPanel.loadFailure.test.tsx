/**
 * @vitest-environment jsdom
 *
 * The frequency audit lists the client-cadence lines whose stored frequency the
 * engine ignores — the rows this card deliberately did not rewrite. The panel
 * hides itself when the count is zero, so a failed initial load used to render
 * exactly like a clean tenant: the action's error was swallowed and the MSP was
 * told nothing, on the strength of a request that never answered.
 *
 * A message error or a thrown error now says the audit could not be loaded. A
 * PERMISSION error still hides the panel: a subject who may not read the audit
 * is not shown an error about it.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const stableTranslation = {
  t: (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_m, k) => String(options?.[k] ?? '')),
  i18n: { language: 'en' },
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => stableTranslation }));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (minor: number) => `$${(minor / 100).toFixed(2)}` }),
}));

// The real shapes: an action error is a returned value, not a throw.
const messageError = { message: 'boom' };
const permissionError = { permissionDenied: true };
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionMessageError: (value: unknown) => value === messageError,
  isActionPermissionError: (value: unknown) => value === permissionError,
}));

const listContractCadenceFrequencyMismatches = vi.fn();
vi.mock('@alga-psa/billing/actions/contractCadenceFrequencyAudit', () => ({
  listContractCadenceFrequencyMismatches: (...args: unknown[]) =>
    listContractCadenceFrequencyMismatches(...args),
}));

import { ContractCadenceFrequencyAuditPanel } from './ContractCadenceFrequencyAuditPanel';

const ERROR_PANEL = '[data-automation-id="contract-cadence-frequency-audit-error"]';
const LIST_PANEL = '[data-automation-id="contract-cadence-frequency-audit"]';

describe('ContractCadenceFrequencyAuditPanel initial load failure', () => {
  afterEach(() => {
    cleanup();
    listContractCadenceFrequencyMismatches.mockReset();
    vi.restoreAllMocks();
  });

  it('says the audit could not be loaded when the action returns a message error', async () => {
    listContractCadenceFrequencyMismatches.mockResolvedValue(messageError);

    const { container } = render(<ContractCadenceFrequencyAuditPanel />);

    await waitFor(() => {
      expect(container.querySelector(ERROR_PANEL)).not.toBeNull();
    });
    expect(container.querySelector(ERROR_PANEL)?.textContent).toContain('Could not load');
    // Never a silent empty panel claiming a clean tenant.
    expect(container.querySelector(LIST_PANEL)).toBeNull();
  });

  it('says the audit could not be loaded when the action throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    listContractCadenceFrequencyMismatches.mockRejectedValue(new Error('network down'));

    const { container } = render(<ContractCadenceFrequencyAuditPanel />);

    await waitFor(() => {
      expect(container.querySelector(ERROR_PANEL)).not.toBeNull();
    });
    expect(container.querySelector(ERROR_PANEL)?.getAttribute('role')).not.toBe(null);
  });

  it('stays hidden for a permission error, which is not the reader to tell', async () => {
    listContractCadenceFrequencyMismatches.mockResolvedValue(permissionError);

    const { container } = render(<ContractCadenceFrequencyAuditPanel />);

    await waitFor(() => {
      expect(listContractCadenceFrequencyMismatches).toHaveBeenCalled();
    });
    expect(container.querySelector(ERROR_PANEL)).toBeNull();
    expect(container.querySelector(LIST_PANEL)).toBeNull();
  });

  it('stays hidden when the tenant genuinely has no mismatches', async () => {
    listContractCadenceFrequencyMismatches.mockResolvedValue({ mismatches: [], totalCount: 0 });

    const { container } = render(<ContractCadenceFrequencyAuditPanel />);

    await waitFor(() => {
      expect(listContractCadenceFrequencyMismatches).toHaveBeenCalled();
    });
    expect(container.querySelector(ERROR_PANEL)).toBeNull();
    expect(container.querySelector(LIST_PANEL)).toBeNull();
  });
});
