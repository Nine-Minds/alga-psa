import { describe, expect, it } from 'vitest';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { clientScopeRefusalActionError } from '../actions/report-actions/reportingActionErrors';
import { isReportAccessRefusal } from './reportRefusal';

/**
 * A report screen has to tell "you may not see this" from "that did not work", because it puts the two
 * in different places: the refusal replaces the report, the failure floats over it. Both arrive as the
 * same two error shapes, so the rule is pinned here with the payloads the server really sends.
 */
describe('isReportAccessRefusal', () => {
  it('counts an access refusal, whichever rule refused', () => {
    expect(
      isReportAccessRefusal(
        permissionError('Permission denied: reports are for internal users only', 'msp/reports:errors.report.access.internalOnly'),
      ),
    ).toBe(true);
    expect(
      isReportAccessRefusal(
        permissionError('Permission denied: inventory-margin requires the pro plan or higher', 'msp/reports:errors.report.access.planRequired'),
      ),
    ).toBe(true);
    // Including a package's own permission check, which is an access boundary just the same.
    expect(
      isReportAccessRefusal(permissionError('Permission denied: inventory:read required', 'features/inventory:errors.permissions.inventoryRead')),
    ).toBe(true);
  });

  it('counts a client-scope refusal, which arrives as a message error', () => {
    // Typed `unknown` because the returned-error types are deliberately uninhabited at the call site:
    // what matters here is the payload that crosses the action boundary, which is what the UI sees.
    const refusal: unknown = clientScopeRefusalActionError({
      code: 'not_client_attributable',
      reportId: 'inventory-margin',
      table: 'stock_movements',
      reason: 'it reads data that is not attributable to a client',
    });
    expect((refusal as { messageKey?: string }).messageKey).toBe(
      'msp/reports:errors.report.clientScopeRefused.not_client_attributable',
    );
    expect(isReportAccessRefusal(refusal)).toBe(true);
  });

  it('does not count an ordinary failure, which must stay a toast over the controls that caused it', () => {
    // The one that matters: answering a bad window with a full-pane notice takes the date pickers away
    // from the person who has to fix it.
    expect(
      isReportAccessRefusal(actionError('Choose a valid report date range.', 'features/inventory:errors.reporting.invalidDateRange')),
    ).toBe(false);
    expect(isReportAccessRefusal(actionError('Missing required report field.', 'msp/reports:errors.report.missingField'))).toBe(false);
    expect(isReportAccessRefusal(actionError('Something went wrong'))).toBe(false);
  });

  it('does not count a payload, or nothing at all', () => {
    expect(isReportAccessRefusal({ rows: [], total_margin_cents: 0 })).toBe(false);
    expect(isReportAccessRefusal(null)).toBe(false);
    expect(isReportAccessRefusal(undefined)).toBe(false);
  });
});
