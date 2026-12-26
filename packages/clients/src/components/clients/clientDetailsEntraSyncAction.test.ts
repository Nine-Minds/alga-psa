import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  formatEntraRunStatusLabel,
  isTerminalEntraRunStatus,
  resolveEntraClientSyncStartState,
  shouldShowEntraSyncAction,
} from './clientDetailsEntraSyncAction';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deClients = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/de/msp/clients.json'), 'utf8'));
const enClients = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../server/public/locales/en/msp/clients.json'), 'utf8'));

const translate = (locale: unknown) => ((key: string, options: Record<string, string>) => {
  const text = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale);
  if (typeof text !== 'string') throw new Error(`No text for ${key}`);
  return text.replace('{{status}}', options.status);
}) as unknown as TFunction;
const t = translate(enClients);
const tDe = translate(deClients);

describe('shouldShowEntraSyncAction', () => {
  it('returns false when client sync flag is disabled', () => {
    expect(shouldShowEntraSyncAction('enterprise', false, { entra_tenant_id: 'entra-1' })).toBe(false);
  });

  it('returns false when edition is not enterprise', () => {
    expect(shouldShowEntraSyncAction('community', true, { entra_tenant_id: 'entra-1' })).toBe(false);
    expect(shouldShowEntraSyncAction(undefined, true, { entra_tenant_id: 'entra-1' })).toBe(false);
  });

  it('T126: returns true for mapped clients and false for unmapped clients', () => {
    expect(shouldShowEntraSyncAction('enterprise', true, { entra_tenant_id: 'entra-mapped' })).toBe(true);
    expect(shouldShowEntraSyncAction('enterprise', true, { entra_tenant_id: '' })).toBe(false);
    expect(shouldShowEntraSyncAction('enterprise', true, { entra_tenant_id: null })).toBe(false);
    expect(shouldShowEntraSyncAction('enterprise', true, null)).toBe(false);
  });

  it('T127: resolves run-id state and non-terminal polling status for client-level sync feedback', () => {
    expect(resolveEntraClientSyncStartState('run-127', t)).toEqual({
      runId: 'run-127',
      statusMessage: 'Entra sync queued',
      shouldPoll: true,
    });
    expect(resolveEntraClientSyncStartState(null, t)).toEqual({
      runId: null,
      statusMessage: 'Entra sync started for this client.',
      shouldPoll: false,
    });

    expect(isTerminalEntraRunStatus('running')).toBe(false);
    expect(isTerminalEntraRunStatus('completed')).toBe(true);
    expect(isTerminalEntraRunStatus('failed')).toBe(true);
    expect(isTerminalEntraRunStatus('partial')).toBe(true);
  });

  it('formatEntraRunStatusLabel produces human labels that never include the opaque workflow id', () => {
    expect(formatEntraRunStatusLabel('queued', t)).toBe('Entra sync queued');
    expect(formatEntraRunStatusLabel('running', t)).toBe('Entra sync running');
    expect(formatEntraRunStatusLabel('completed', t)).toBe('Entra sync completed');
    expect(formatEntraRunStatusLabel('failed', t)).toBe('Entra sync failed');
    expect(formatEntraRunStatusLabel('partial', t)).toBe('Entra sync completed with issues');
    // Unknown raw status falls back to a compact prefix but still omits any id
    expect(formatEntraRunStatusLabel('weird-status', t)).toBe('Entra sync: weird-status');
    expect(formatEntraRunStatusLabel(null, t)).toBe('Sync status unavailable');
  });

  it('writes every status in the language of the reader', () => {
    expect(['queued', 'running', 'completed', 'failed', 'partial'].map((status) => formatEntraRunStatusLabel(status, tDe))).toEqual([
      'Entra-Synchronisierung in Warteschlange',
      'Entra-Synchronisierung läuft',
      'Entra-Synchronisierung abgeschlossen',
      'Entra-Synchronisierung fehlgeschlagen',
      'Entra-Synchronisierung mit Problemen abgeschlossen',
    ]);
    expect(resolveEntraClientSyncStartState(null, tDe).statusMessage).toBe('Entra-Synchronisierung für diesen Kunden gestartet.');
  });

  it('T140: disabling client sync action flag hides entrypoint while preserving existing run-id status representation', () => {
    expect(
      shouldShowEntraSyncAction('enterprise', false, { entra_tenant_id: 'entra-tenant-140' })
    ).toBe(false);

    expect(resolveEntraClientSyncStartState('run-140-history', t)).toEqual({
      runId: 'run-140-history',
      statusMessage: 'Entra sync queued',
      shouldPoll: true,
    });
  });
});
