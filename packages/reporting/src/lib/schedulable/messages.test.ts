import { describe, expect, it } from 'vitest';
import { reportMessage, translateReportMessage } from './messages';

describe('persisted report messages', () => {
  it('translates nested refusal codes when a different viewer opens the schedule', () => {
    const stored = reportMessage('scheduledReports.runError.ownerAccess', 'Owner refused: {{reason}}', {
      reason: reportMessage('scheduledReports.accessRefusal.inactive', 'The user is inactive'),
    });
    const french: Record<string, string> = {
      'scheduledReports.runError.ownerAccess': 'Accès refusé : {{reason}}',
      'scheduledReports.accessRefusal.inactive': 'Utilisateur désactivé',
    };
    expect(translateReportMessage(stored, (key, options) => french[key].replace('{{reason}}', String(options?.reason))))
      .toBe('Accès refusé : Utilisateur désactivé');
  });
  it('does not display legacy raw exceptions to the viewer', () => {
    expect(translateReportMessage('database password error', (key) => key))
      .toBe('scheduledReports.runError.executionFailed');
  });
});
