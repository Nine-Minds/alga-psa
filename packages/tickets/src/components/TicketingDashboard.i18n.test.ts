// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pseudoPattern } from '../../../../tools/i18n/lib/pseudo-locale.mjs';

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(read(relativePath)) as T;
}

function getLeaf(record: Record<string, unknown>, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((value, key) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return (value as Record<string, unknown>)[key];
  }, record);
}

describe('ticketing dashboard i18n wiring contract', () => {
  it('T010: wires the dashboard shell and primary filter chrome through features/tickets translations', () => {
    const source = read('./TicketingDashboard.tsx') + read('./ticketListFilters.tsx') + read('./BulkBundleDialog.tsx');

    expect(source).toContain("const { t } = useTranslation('features/tickets');");
    expect(source).toContain("t('dashboard.title', 'Ticketing dashboard')");
    expect(source).toContain("t('dashboard.addTicket', 'Add ticket')");
    expect(source).toContain("t('dashboard.filters.allAssignees', 'All assignees')");
    expect(source).toContain("t('dashboard.filters.selectStatus', 'Select status')");
    expect(source).toContain("t('dashboard.filters.responseState', 'Response state')");
    expect(source).toContain("t('responseState.awaitingClient', 'Awaiting client')");
    expect(source).toContain("t('responseState.awaitingInternal', 'Awaiting internal')");
    expect(source).toContain("t('filters.allPriorities', 'All priorities')");
    expect(source).toContain("t('dashboard.filters.allDueDates', 'All due dates')");
    expect(source).toContain("t('dashboard.filters.dueDate', 'Due date')");
    expect(source).toContain("t('dashboard.filters.slaStatus', 'SLA status')");
    expect(source).toContain("t('filters.category', 'Filter by category')");
    expect(source).toContain("t('filters.search', 'Search tickets and comments...')");
    expect(source).toContain("t('dashboard.bundledToggle', 'Bundled')");
  });

  it('T010d: wires the smart search affordance through features/tickets translations', () => {
    const source = read('./TicketingDashboard.tsx');
    const en = readJson<Record<string, unknown>>('../../../../server/public/locales/en/features/tickets.json');
    const pseudo = readJson<Record<string, unknown>>('../../../../server/public/locales/xx/features/tickets.json');

    expect(source).toContain("t('filters.searchSmart', 'Search tickets and comments… Enter for smart search')");
    expect(source).toContain("t('smartSearch.run', 'Smart search')");
    expect(source).toContain("t('smartSearch.runTitle', 'Score the filtered tickets against this query')");

    for (const key of [
      'filters.searchSmart',
      'smartSearch.run',
      'smartSearch.strong',
      'smartSearch.possible',
      'smartSearch.unlikely',
      'smartSearch.scoring',
      'smartSearch.cancel',
      'smartSearch.exit',
      'smartSearch.rerun',
      'smartSearch.unscored',
      'smartSearch.notConfigured',
    ]) {
      expect(typeof getLeaf(en, key), key).toBe('string');
      const pseudoValue = getLeaf(pseudo, key);
      expect(typeof pseudoValue, key).toBe('string');
      expect(pseudoValue as string, key).toMatch(pseudoPattern('xx'));
    }
  });

  it('T026: wires the seat technician list views and their empty state through features/tickets translations', () => {
    const en = readJson<Record<string, unknown>>('../../../../server/public/locales/en/features/tickets.json');
    const pseudo = readJson<Record<string, unknown>>('../../../../server/public/locales/xx/features/tickets.json');
    expect(read('./TicketingDashboard.tsx')).toContain("t('dashboard.seatViews.empty'");
    expect(read('../../../co-managed/src/seatTicketListViews.ts')).toContain("labelKey: 'dashboard.seatViews.clientIt'");
    for (const key of ['clientIt', 'msp', 'unassigned', 'all', 'empty'].map((k) => `dashboard.seatViews.${k}`)) {
      expect(typeof getLeaf(en, key), key).toBe('string');
      expect(getLeaf(pseudo, key) as string, key).toMatch(pseudoPattern('xx'));
    }
  });

  it('T010b: wires the View menu chrome through features/tickets translations', () => {
    // The density slider moved out of the toolbar and into the View menu, which
    // also owns columns and the save/reset default-view items. The keys are
    // unchanged; only the file that renders them moved.
    const source = read('./TicketViewMenu.tsx');

    expect(source).toContain("t('dashboard.viewMenu.label', 'View')");
    expect(source).toContain("t('dashboard.viewMenu.columns', 'Columns')");
    expect(source).toContain("t('dashboard.viewMenu.density', 'Density')");
    expect(source).toContain("t('dashboard.viewMenu.saveBoardDefault', \"Save as this board's default view\")");
    expect(source).toContain("t('dashboard.viewMenu.resetToTenant', 'Reset to tenant default')");
    expect(source).toContain("t('dashboard.spacing.compact', 'Compact')");
    expect(source).toContain("t('dashboard.spacing.spacious', 'Spacious')");
    expect(source).toContain("t('dashboard.spacing.decrease', 'Decrease ticket list spacing')");
    expect(source).toContain("t('dashboard.spacing.increase', 'Increase ticket list spacing')");
    expect(source).toContain("t('dashboard.spacing.reset', 'Reset ticket list spacing')");
  });

  it('T010c: wires the board header through features/tickets translations', () => {
    const source = read('./BoardHeader.tsx');

    expect(source).toContain("t('dashboard.boardHeader.open', 'Open')");
    expect(source).toContain("t('dashboard.boardHeader.overdue', 'Overdue')");
    expect(source).toContain("t('dashboard.boardHeader.slaBreach', 'SLA breach')");
    expect(source).toContain("t('dashboard.boardHeader.unassigned', 'Unassigned')");
    expect(source).toContain("t('dashboard.boardHeader.managedBy', 'Managed by')");
    expect(source).toContain("t('dashboard.boardHeader.sla', 'SLA')");
  });

  it('T011: keeps the dashboard shell/bulk chrome backed by xx pseudo-locale strings instead of raw English', () => {
    const source = read('./TicketingDashboard.tsx') + read('./ticketListFilters.tsx') + read('./BulkBundleDialog.tsx');
    const pseudo = readJson<Record<string, unknown>>('../../../../server/public/locales/xx/features/tickets.json');

    const pseudoKeys = [
      'dashboard.title',
      'dashboard.addTicket',
      'dashboard.filters.allAssignees',
      // The standalone export button (dashboard.exportDisabledTooltip) was replaced
      // by the ShareActionsMenu; its chrome keys are pseudo-localized instead.
      'dashboard.shareTooltip',
      'dashboard.exportAction',
      'dashboard.drawer.clientLoadFailed',
      'bulk.move.dialogTitle',
      'bulk.delete.dialogTitle',
      'bulk.bundle.dialogTitle',
      'bulk.bundle.membersLabel',
      'bulk.bundle.addTicketSearchPlaceholder',
      'bulk.bundle.needMoreTickets',
    ];

    for (const key of pseudoKeys) {
      expect(source).toContain(`t('${key}'`);
      expect(getLeaf(pseudo, key)).toMatch(pseudoPattern('xx'));
    }

    expect(getLeaf(pseudo, 'bulk.move.success_one')).toMatch(pseudoPattern('xx'));

    expect(getLeaf(pseudo, 'bulk.move.success_one')).toContain('{{count}}');
    expect(getLeaf(pseudo, 'bulk.move.success_other')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'bulk.move.success_other')).toContain('{{count}}');
    expect(getLeaf(pseudo, 'bulk.delete.success_one')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'bulk.delete.success_one')).toContain('{{count}}');
    expect(getLeaf(pseudo, 'bulk.delete.success_other')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'bulk.delete.success_other')).toContain('{{count}}');
  });

  it('T012: uses count interpolation for bulk move/delete success toasts', () => {
    const source = read('./TicketingDashboard.tsx');

    expect(source).toContain("toast.success(t('bulk.move.success', {");
    expect(source).toContain('count: result.movedIds.length');
    expect(source).toContain("defaultValue: result.movedIds.length === 1 ? '{{count}} ticket moved' : '{{count}} tickets moved'");

    expect(source).toContain("toast.success(t('bulk.delete.success', {");
    expect(source).toContain('count: result.deletedIds.length');
    expect(source).toContain("defaultValue: result.deletedIds.length === 1 ? '{{count}} ticket deleted' : '{{count}} tickets deleted'");
  });

  it('T013: routes dashboard loading, empty-state, and error feedback through translations', () => {
    const source = read('./TicketingDashboard.tsx');

    expect(source).toContain("t('dashboard.drawer.loading', 'Loading...')");
    expect(source).toContain("t('dashboard.drawer.clientNotFound', 'Client not found.')");
    expect(source).toContain("t('dashboard.drawer.clientLoadFailed', 'Failed to load client.')");
    expect(source).toContain("t('errors.loadBundledTickets', 'Failed to load bundled tickets')");
    expect(source).toContain("t('bulk.move.noTicketsSelected', 'No tickets selected.')");
    expect(source).toContain("t('bulk.delete.noTicketsSelected', 'No tickets selected.')");
  });
});
