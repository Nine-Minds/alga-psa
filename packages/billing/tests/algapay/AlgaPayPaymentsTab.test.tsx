/**
 * @vitest-environment jsdom
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type {
  AlgaPayConnectionView,
  AlgaPayMerchantMappingView,
} from '../../src/services/algapay/connectionService';

const actionsMock = vi.hoisted(() => ({
  getAlgaPayConnectionStatusAction: vi.fn(),
  listAlgaPayMerchantMappingsAction: vi.fn(),
  startAlgaPayConnectionAction: vi.fn(),
  pollAlgaPayConnectionAction: vi.fn(),
  refreshAlgaPayConnectionAction: vi.fn(),
  reauthorizeAlgaPayConnectionAction: vi.fn(),
  revokeAlgaPayConnectionAction: vi.fn(),
  retryAlgaPayRemoteRevokeAction: vi.fn(),
  setDefaultAlgaPayMerchantAction: vi.fn(),
  initiateAlgaPayTransferAction: vi.fn(),
  reconcileAlgaPayTransferAction: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../../src/actions/algapayConnectionActions', () => actionsMock);

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: Record<string, unknown> | string) => {
      const template =
        typeof opts === 'string'
          ? opts
          : typeof opts?.defaultValue === 'string'
            ? opts.defaultValue
            : _key;
      if (typeof opts === 'object' && opts !== null) {
        return template.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
          opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`,
        );
      }
      return template;
    },
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
  }),
}));

import AlgaPayPaymentsTab from '../../src/components/billing-dashboard/payments/AlgaPayPaymentsTab';

const CONN_UUID = '11111111-1111-4111-8111-111111111111';
const MAPPING_1_UUID = '22222222-2222-4222-8222-222222222222';
const MAPPING_2_UUID = '33333333-3333-4333-8333-333333333333';
const MAPPING_3_UUID = '44444444-4444-4444-8444-444444444444';
const TERMS_UUID = '55555555-5555-4555-8555-555555555555';

function makeConnection(overrides: Partial<AlgaPayConnectionView> = {}): AlgaPayConnectionView {
  return {
    connectionId: CONN_UUID,
    status: 'ready',
    health: 'healthy',
    lastSyncAt: '2026-12-13T18:00:00Z',
    merchant: {
      displayName: 'Northwind MSP',
      country: 'DE',
      supportedCurrencies: ['EUR', 'GBP'],
    },
    verificationState: 'verified',
    pendingRequirements: [],
    grants: ['payments:write', 'events:read'],
    enabledCapabilities: {
      ach_debit: true,
      card: true,
      autopay: false,
      delegated_delivery: true,
      pdf_transfer: false,
      refunds: true,
    },
    terms: {
      termsId: TERMS_UUID,
      version: 'v1.2',
      acceptedAt: '2026-12-10T10:00:00Z',
    },
    degradedReason: null,
    flow: { state: 'none', expiresAt: null },
    remoteRevokePending: false,
    remoteRevokeReason: null,
    remoteRevokeDetail: null,
    revokedAt: null,
    feeSchedule: {
      version: 'v1-eu-1',
      reference: 'fees_eu_1',
      currency: 'EUR',
      effectiveAt: '2026-12-01T00:00:00Z',
      card: { percentageBasisPoints: 290, fixedAmount: 30 },
      achDebit: { flatAmount: 0 },
      returnFee: 500,
      disputeFee: 1500,
    },
    consoleUrl: 'https://console.algapay.example/merchants/merch_eu_1',
    writerGeneration: 1,
    transferState: null,
    writerFenced: false,
    usable: true,
    canReauthorize: false,
    ...overrides,
  };
}

function makeMapping(overrides: Partial<AlgaPayMerchantMappingView> = {}): AlgaPayMerchantMappingView {
  return {
    mappingId: MAPPING_1_UUID,
    connectionId: CONN_UUID,
    provider: 'algapay',
    isDefault: true,
    status: 'active',
    writerGeneration: 1,
    merchantDisplayName: 'Northwind MSP',
    merchantCountry: 'DE',
    supportedCurrencies: ['EUR', 'GBP'],
    connectionStatus: 'ready',
    usable: true,
    ...overrides,
  };
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('AlgaPayPaymentsTab (S12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionsMock.listAlgaPayMerchantMappingsAction.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders pre-connection review (terms, data sharing, methods/fees), starts hosted onboarding, shows approval link, and polls to ready', async () => {
    const pendingView = makeConnection({
      status: 'pending_authorization',
      health: 'unknown',
      merchant: null,
      terms: null,
      feeSchedule: null,
      consoleUrl: null,
      usable: false,
      flow: { state: 'awaiting_approval', expiresAt: '2026-12-13T20:00:00Z' },
    });
    const readyView = makeConnection();

    actionsMock.getAlgaPayConnectionStatusAction
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(pendingView);
    actionsMock.startAlgaPayConnectionAction.mockResolvedValue({
      status: 'pending_authorization',
      approval: {
        approvalUrl: 'https://onboard.algapay.example/approve/abc123',
        expiresAt: '2026-12-13T20:00:00Z',
      },
    });
    actionsMock.pollAlgaPayConnectionAction.mockResolvedValue(readyView);

    render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getByText('Terms and scope')).toBeInTheDocument();
    });
    expect(screen.getByText('Data sharing')).toBeInTheDocument();
    expect(screen.getByText('Payment methods and fees')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Start hosted onboarding/i }));

    await waitFor(() => {
      expect(actionsMock.startAlgaPayConnectionAction).toHaveBeenCalledTimes(1);
    });
    const approvalLink = await screen.findByRole('link', { name: /Open AlgaPay approval/i });
    expect(approvalLink).toHaveAttribute('href', 'https://onboard.algapay.example/approve/abc123');
    expect(approvalLink).toHaveAttribute('target', '_blank');
    expect(approvalLink).toHaveAttribute('rel', 'noopener noreferrer');

    fireEvent.click(screen.getByRole('button', { name: /Check status/i }));

    await waitFor(() => {
      expect(actionsMock.pollAlgaPayConnectionAction).toHaveBeenCalled();
      expect(screen.getByText('Northwind MSP')).toBeInTheDocument();
    });
  });

  it.each(['expired', 'abandoned'] as const)(
    'handles pending_authorization %s flow state and allows clean restart',
    async (flowState) => {
      actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
        makeConnection({
          status: 'pending_authorization',
          merchant: null,
          terms: null,
          feeSchedule: null,
          consoleUrl: null,
          usable: false,
          flow: { state: flowState, expiresAt: '2026-12-13T17:00:00Z' },
        }),
      );
      actionsMock.startAlgaPayConnectionAction.mockResolvedValue({
        status: 'pending_authorization',
        approval: {
          approvalUrl: 'https://onboard.algapay.example/approve/fresh',
          expiresAt: '2026-12-13T21:00:00Z',
        },
      });

      render(<AlgaPayPaymentsTab />);

      await waitFor(() => {
        expect(
          screen.getByText(
            flowState === 'expired' ? 'Onboarding link expired' : 'Onboarding was cancelled',
          ),
        ).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Restart onboarding/i }));

      await waitFor(() => {
        expect(actionsMock.startAlgaPayConnectionAction).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('link', { name: /Open AlgaPay approval/i })).toHaveAttribute(
          'href',
          'https://onboard.algapay.example/approve/fresh',
        );
      });
    },
  );

  it('opens recovery, checks status and refreshes readiness for the pending connection', async () => {
    const pending = makeConnection({
      status: 'pending_requirements',
      verificationState: 'unverified',
      pendingRequirements: ['bank_account', 'tax_id'],
      usable: false,
      canReauthorize: true,
    });
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(pending);
    actionsMock.pollAlgaPayConnectionAction.mockResolvedValue(pending);
    actionsMock.refreshAlgaPayConnectionAction.mockResolvedValue(makeConnection());
    actionsMock.reauthorizeAlgaPayConnectionAction.mockResolvedValue({
      status: 'pending_requirements',
      approval: {
        approvalUrl: 'http://127.0.0.1:14335/approve/fixture',
        expiresAt: '2026-12-13T22:00:00Z',
      },
    });

    render(<AlgaPayPaymentsTab />);

    expect(await screen.findByText('Additional verification required')).toBeInTheDocument();
    expect(screen.getByText('Connect a settlement bank account')).toBeInTheDocument();
    expect(screen.getByText('Verify tax identification details')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Resume verification/i }));

    await waitFor(() => {
      expect(actionsMock.reauthorizeAlgaPayConnectionAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
      });
      expect(screen.getByRole('link', { name: /Open AlgaPay approval/i })).toHaveAttribute(
        'href',
        'http://127.0.0.1:14335/approve/fixture',
      );
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check status', exact: true }));
    await waitFor(() => {
      expect(actionsMock.pollAlgaPayConnectionAction).toHaveBeenCalledWith({ connectionId: CONN_UUID });
      expect(screen.queryByRole('link', { name: /Open AlgaPay approval/i })).not.toBeInTheDocument();
    });
    expect(screen.getByText('Additional verification required')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => {
      expect(actionsMock.refreshAlgaPayConnectionAction).toHaveBeenCalledWith({ connectionId: CONN_UUID });
      expect(screen.getByText('Ready', { exact: true })).toBeInTheDocument();
    });
  });

  it('shows submitted verification under review without prompting for reauthorization', async () => {
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({ status: 'pending_requirements', verificationState: 'pending', pendingRequirements: [], usable: false }),
    );

    render(<AlgaPayPaymentsTab />);

    expect(await screen.findByText('Verification under review')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume verification' })).not.toBeInTheDocument();
  });

  it('renders ready state with non-USD fee schedule (EUR + explicit zero vs null), JPY zero-decimal currency, merchant console link, and disconnect confirmation dialog', async () => {
    const eurConnection = makeConnection();
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(eurConnection);
    actionsMock.listAlgaPayMerchantMappingsAction.mockResolvedValue([makeMapping()]);
    actionsMock.revokeAlgaPayConnectionAction.mockResolvedValue(
      makeConnection({
        status: 'disconnected',
        revokedAt: '2026-12-13T19:15:00Z',
        remoteRevokePending: false,
        usable: false,
      }),
    );

    const { container } = render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getAllByText('Northwind MSP').length).toBeGreaterThanOrEqual(1);
    });

    // Zero raw UUIDs rendered anywhere in visible text
    expect(container.textContent).not.toContain(CONN_UUID);
    expect(container.textContent).not.toContain(MAPPING_1_UUID);
    expect(container.textContent).not.toContain(TERMS_UUID);

    // Capabilities & Terms
    expect(screen.getByText('Online ACH debit')).toBeInTheDocument();
    expect(screen.getByText('Card payments')).toBeInTheDocument();
    expect(screen.getByText('Autopay')).toBeInTheDocument();
    expect(screen.getByText('Delegated invoice delivery')).toBeInTheDocument();
    expect(screen.getByText('Invoice PDF transfer')).toBeInTheDocument();
    expect(screen.getByText('Refunds')).toBeInTheDocument();
    expect(screen.getByText('Terms v1.2')).toBeInTheDocument();

    // Non-USD EUR fee formatting + explicit zero ACH fee distinct from unavailable
    expect(screen.getByText(/2\.90%/)).toBeInTheDocument();
    expect(screen.getByText(/€0\.30/)).toBeInTheDocument();
    expect(screen.getByText(/€0\.00 \(no fee\)/)).toBeInTheDocument();
    expect(screen.getByText(/€5\.00/)).toBeInTheDocument();
    expect(screen.getByText(/€15\.00/)).toBeInTheDocument();
    expect(screen.getByText('Schedule v1-eu-1')).toBeInTheDocument();

    // Independent Merchant Console link
    const consoleLink = screen.getByRole('link', { name: /Open Merchant Console/i });
    expect(consoleLink).toHaveAttribute('href', 'https://console.algapay.example/merchants/merch_eu_1');
    expect(consoleLink).toHaveAttribute('target', '_blank');
    expect(consoleLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText(/uses its own sign-in and access checks/i)).toBeInTheDocument();

    // Disconnect requires explicit confirmation via Dialog
    fireEvent.click(screen.getByRole('button', { name: /^Disconnect$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/immediately blocks new AlgaPay collection attempts/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Existing financial history/i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /Disconnect AlgaPay/i }));
    await waitFor(() => {
      expect(actionsMock.revokeAlgaPayConnectionAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
        confirm: true,
      });
    });
  });

  it('distinguishes feeSchedule === null ("Fees unavailable") from explicit 0 amounts and formats zero-decimal JPY correctly', async () => {
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        merchant: { displayName: 'Tokyo Cloud KK', country: 'JP', supportedCurrencies: ['JPY'] },
        feeSchedule: null,
      }),
    );

    const { unmount } = render(<AlgaPayPaymentsTab />);
    await waitFor(() => {
      expect(screen.getByText(/Fees unavailable/i)).toBeInTheDocument();
    });
    unmount();

    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        merchant: { displayName: 'Tokyo Cloud KK', country: 'JP', supportedCurrencies: ['JPY'] },
        feeSchedule: {
          version: 'v1-jp-1',
          reference: 'fees_jp_1',
          currency: 'JPY',
          effectiveAt: '2026-12-01T00:00:00Z',
          card: { percentageBasisPoints: 325, fixedAmount: 40 },
          achDebit: { flatAmount: 150 },
          returnFee: 0,
          disputeFee: 1800,
        },
      }),
    );

    render(<AlgaPayPaymentsTab />);
    await waitFor(() => {
      expect(screen.getByText(/3\.25%/)).toBeInTheDocument();
    });
    expect(screen.getByText(/¥40/)).toBeInTheDocument();
    expect(screen.getByText(/¥150/)).toBeInTheDocument();
    expect(screen.getByText(/¥0 \(no fee\)/)).toBeInTheDocument();
    expect(screen.getByText(/¥1,800/)).toBeInTheDocument();
  });

  it('keeps last synced snapshot and marks it stale when refresh fails', async () => {
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(makeConnection());
    actionsMock.refreshAlgaPayConnectionAction.mockResolvedValue({
      actionError: 'AlgaPay could not be reached or refused the request. No changes were made.',
      messageKey: 'msp/billing-settings:algapay.errors.remote',
    });

    render(<AlgaPayPaymentsTab />);
    await waitFor(() => {
      expect(screen.getByText('Schedule v1-eu-1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Refresh status/i }));

    await waitFor(() => {
      expect(screen.getAllByText('Stale').length).toBeGreaterThanOrEqual(2);
    });
    // Fee schedule snapshot is preserved, not cleared
    expect(screen.getByText('Schedule v1-eu-1')).toBeInTheDocument();
  });

  it('renders restricted state with degraded reason, requirements, and recovery action', async () => {
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        status: 'restricted',
        degradedReason: 'compliance_hold',
        pendingRequirements: ['identity_document'],
        usable: false,
        canReauthorize: true,
      }),
    );
    actionsMock.reauthorizeAlgaPayConnectionAction.mockResolvedValue({
      status: 'restricted',
      approval: {
        approvalUrl: 'https://onboard.algapay.example/resolve/r1',
        expiresAt: '2026-12-13T23:00:00Z',
      },
    });

    render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getByText('Merchant account restricted')).toBeInTheDocument();
    });
    expect(screen.getByText(/under compliance review/i)).toBeInTheDocument();
    expect(screen.getByText('Provide identity verification')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Reauthorize and resolve requirements/i }));
    await waitFor(() => {
      expect(actionsMock.reauthorizeAlgaPayConnectionAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
      });
    });
  });

  it('renders offline state with stale badges and handles writerFenced -> transfer -> reconcile flow', async () => {
    const fencedView = makeConnection({
      status: 'offline',
      health: 'degraded',
      degradedReason: 'stale_writer_generation',
      writerFenced: true,
      transferState: null,
      usable: false,
      canReauthorize: true,
    });
    const awaitingTransferView = makeConnection({
      ...fencedView,
      transferState: 'awaiting_approval',
    });
    const reconcilePendingView = makeConnection({
      ...fencedView,
      writerFenced: false,
      transferState: 'reconciliation_pending',
    });
    const restoredReadyView = makeConnection({
      status: 'ready',
      health: 'healthy',
      writerFenced: false,
      transferState: null,
      usable: true,
    });

    actionsMock.getAlgaPayConnectionStatusAction
      .mockResolvedValueOnce(fencedView)
      .mockResolvedValueOnce(awaitingTransferView);
    actionsMock.initiateAlgaPayTransferAction.mockResolvedValue({
      status: 'offline',
      approval: {
        approvalUrl: 'https://onboard.algapay.example/transfer/t1',
        expiresAt: '2026-12-13T23:00:00Z',
      },
    });
    actionsMock.pollAlgaPayConnectionAction.mockResolvedValue(reconcilePendingView);
    actionsMock.reconcileAlgaPayTransferAction.mockResolvedValue({
      view: restoredReadyView,
      writerGeneration: 2,
      snapshotId: 'snap_1',
      highWaterCursor: 'cur_2',
      highWaterSequence: 2,
      reconciledDelegationCount: 3,
    });

    render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getByText('Installation superseded by a newer writer')).toBeInTheDocument();
    });
    // Capabilities and fee schedule are badged as Stale while offline
    expect(screen.getAllByText('Stale').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: /Start transfer \/ writer rotation/i }));
    await waitFor(() => {
      expect(actionsMock.initiateAlgaPayTransferAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
        reason: 'writer_rotation',
      });
    });

    fireEvent.click(screen.getAllByRole('button', { name: /Check transfer status/i })[0]);
    await waitFor(() => {
      expect(screen.getByText('Transfer reconciliation required')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Reconcile transfer/i }));
    await waitFor(() => {
      expect(actionsMock.reconcileAlgaPayTransferAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
      });
      expect(screen.getByText('Ready')).toBeInTheDocument();
    });
  });

  it('renders plain offline state with reauthorize action when not fenced', async () => {
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        status: 'offline',
        health: 'disconnected',
        degradedReason: 'credentials_rejected',
        writerFenced: false,
        transferState: null,
        usable: false,
        canReauthorize: true,
      }),
    );
    actionsMock.reauthorizeAlgaPayConnectionAction.mockResolvedValue({
      status: 'offline',
      approval: {
        approvalUrl: 'https://onboard.algapay.example/reauth/1',
        expiresAt: '2026-12-13T23:00:00Z',
      },
    });

    render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getByText('AlgaPay connection is offline')).toBeInTheDocument();
    });
    expect(screen.getByText(/rejected the stored credentials/i)).toBeInTheDocument();
    expect(screen.getAllByText('Stale').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: /Reauthorize connection/i }));
    await waitFor(() => {
      expect(actionsMock.reauthorizeAlgaPayConnectionAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
      });
    });
  });

  it('handles disconnected state: clean reconnect vs remoteRevokePending blocking reconnect', async () => {
    // 1. Clean disconnected -> allows reconnect
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        status: 'disconnected',
        revokedAt: '2026-12-13T16:00:00Z',
        remoteRevokePending: false,
        usable: false,
      }),
    );

    const { unmount } = render(<AlgaPayPaymentsTab />);
    await waitFor(() => {
      expect(screen.getByText(/Existing financial history/i)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Connect AlgaPay/i })).toBeInTheDocument();
    unmount();

    // 2. needs_reconciliation -> blocks reconnect, maps detail safely (no raw machine token), offers Retry verification
    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(
      makeConnection({
        status: 'disconnected',
        revokedAt: '2026-12-13T16:00:00Z',
        remoteRevokePending: true,
        remoteRevokeReason: 'needs_reconciliation',
        remoteRevokeDetail: 'remote_not_found',
        usable: false,
      }),
    );
    actionsMock.retryAlgaPayRemoteRevokeAction.mockResolvedValue(
      makeConnection({
        status: 'disconnected',
        revokedAt: '2026-12-13T16:00:00Z',
        remoteRevokePending: true,
        remoteRevokeReason: 'cleanup_pending',
        remoteRevokeDetail: null,
        usable: false,
      }),
    );

    const { container } = render(<AlgaPayPaymentsTab />);
    await waitFor(() => {
      expect(screen.getByText('Remote disconnect needs reconciliation')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Connect AlgaPay/i })).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('remote_not_found');
    expect(screen.getByText(/did not recognize the connection identifier/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Merchant Console/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry verification/i }));
    await waitFor(() => {
      expect(actionsMock.retryAlgaPayRemoteRevokeAction).toHaveBeenCalledWith({
        connectionId: CONN_UUID,
      });
      expect(screen.getByRole('button', { name: /Finish cleanup/i })).toBeInTheDocument();
    });
  });

  it('switches default merchant among usable mappings, states future-obligations-only, disables non-usable mappings, and shows zero raw UUIDs', async () => {
    const mappings: AlgaPayMerchantMappingView[] = [
      makeMapping({
        mappingId: MAPPING_1_UUID,
        isDefault: true,
        merchantDisplayName: 'Northwind EU',
        merchantCountry: 'DE',
        supportedCurrencies: ['EUR'],
        status: 'active',
        usable: true,
      }),
      makeMapping({
        mappingId: MAPPING_2_UUID,
        isDefault: false,
        merchantDisplayName: 'Northwind UK',
        merchantCountry: 'GB',
        supportedCurrencies: ['GBP'],
        status: 'active',
        usable: true,
      }),
      makeMapping({
        mappingId: MAPPING_3_UUID,
        isDefault: false,
        merchantDisplayName: 'Legacy Transferring Merchant',
        merchantCountry: 'CA',
        supportedCurrencies: ['CAD'],
        status: 'transferring',
        usable: false,
      }),
    ];

    actionsMock.getAlgaPayConnectionStatusAction.mockResolvedValue(makeConnection());
    actionsMock.listAlgaPayMerchantMappingsAction.mockResolvedValue(mappings);
    actionsMock.setDefaultAlgaPayMerchantAction.mockResolvedValue({
      ...mappings[1],
      isDefault: true,
    });

    const { container } = render(<AlgaPayPaymentsTab />);

    await waitFor(() => {
      expect(screen.getByText('Northwind UK')).toBeInTheDocument();
    });

    // Future obligations only notice
    expect(screen.getByText(/applies to future obligations only/i)).toBeInTheDocument();

    // Non-usable transferring mapping is disabled
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios[0]).toBeChecked();
    expect(radios[1]).not.toBeDisabled();
    expect(radios[2]).toBeDisabled();
    expect(screen.getByText('Transferring')).toBeInTheDocument();

    // Zero raw UUIDs rendered in DOM text
    for (const uuid of [CONN_UUID, MAPPING_1_UUID, MAPPING_2_UUID, MAPPING_3_UUID]) {
      expect(container.textContent).not.toContain(uuid);
    }

    // Select second merchant and save
    fireEvent.click(radios[1]);
    fireEvent.click(screen.getByRole('button', { name: /Set as default merchant/i }));

    await waitFor(() => {
      expect(actionsMock.setDefaultAlgaPayMerchantAction).toHaveBeenCalledWith({
        mappingId: MAPPING_2_UUID,
      });
    });
  });

  it('CE independence: S12 payments components and hooks have zero @enterprise or ee/ imports', () => {
    const paymentsDir = path.resolve(
      __dirname,
      '../../src/components/billing-dashboard/payments',
    );
    const files = fs.readdirSync(paymentsDir).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(5);

    for (const file of files) {
      const content = fs.readFileSync(path.join(paymentsDir, file), 'utf8');
      expect(content, `${file} must not import from @enterprise`).not.toMatch(/['"]@enterprise/);
      expect(content, `${file} must not import from ee/`).not.toMatch(/['"][./]*ee\//);
    }
  });
});
