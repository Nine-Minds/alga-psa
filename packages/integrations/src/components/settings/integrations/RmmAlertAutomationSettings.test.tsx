// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RmmAlertAutomationSettings } from './RmmAlertAutomationSettings';

const actions = vi.hoisted(() => ({ updateRmmAlertRule: vi.fn() }));

const rule = vi.hoisted(() => (id: string, name: string, pattern: string, patternIssue?: string) => ({
  tenant: 'tenant',
  rule_id: id,
  integration_id: 'integration',
  name,
  is_active: true,
  priority_order: 0,
  conditions: { join: 'and', clauses: [], legacyMessagePattern: pattern },
  actions: { createTicket: true },
  patternIssue,
}));

vi.mock('../../../actions/integrations/rmmAlertRuleActions', () => ({
  listRmmAlertRules: vi.fn(async () => ({
    success: true,
    data: [
      rule('skipped', 'Lookahead rule', '(?=disk)', 'unsupported'),
      rule('running', 'Plain rule', 'disk'),
    ],
  })),
  updateRmmAlertRule: actions.updateRmmAlertRule,
  createRmmAlertRule: vi.fn(),
  deleteRmmAlertRule: vi.fn(),
  reorderRmmAlertRules: vi.fn(),
  listRmmMaintenanceWindows: vi.fn(async () => ({ success: true, data: [] })),
  createRmmMaintenanceWindow: vi.fn(),
  updateRmmMaintenanceWindow: vi.fn(),
  deleteRmmMaintenanceWindow: vi.fn(),
  getRmmAlertRuleFormOptions: vi.fn(async () => ({
    success: true,
    data: { boards: [], priorities: [], closedStatuses: [], users: [], organizations: [] },
  })),
  getRmmAlertPollingSettings: vi.fn(async () => ({ success: false })),
  updateRmmAlertPollingSettings: vi.fn(),
}));

// The real hooks hand back stable references; the component's load effect depends on that.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }), useOptionalI18n: () => null };
});
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));

afterEach(cleanup);

const BADGE = 'integrations.rmm.alertAutomation.rules.patternSkipped.unsupported';

describe('RmmAlertAutomationSettings stored message patterns', () => {
  it('badges only the rule whose pattern is skipped, and lets the pattern be removed', async () => {
    actions.updateRmmAlertRule.mockResolvedValue({ success: true, data: {} });
    render(<RmmAlertAutomationSettings integrationId="integration" provider="ninjaone" />);

    await screen.findByText('Lookahead rule');
    expect(screen.getAllByText(BADGE)).toHaveLength(1);

    // The built Button keeps its id out of jsdom, so address controls by role.
    fireEvent.click(screen.getAllByRole('button', { name: 'integrations.rmm.alertAutomation.actions.editRule' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'integrations.rmm.alertAutomation.predicate.remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'integrations.rmm.alertAutomation.actions.saveRule' }));

    await waitFor(() => expect(actions.updateRmmAlertRule).toHaveBeenCalled());
    expect(actions.updateRmmAlertRule.mock.calls[0][0].conditions).toEqual({ join: 'and', clauses: [] });
  });
});
