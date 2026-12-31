/**
 * T313 — F152 of `ee/plans/2026-11-21-itil-remediation`.
 *
 * A board-owned field the rules refuse (R6) reaches a workflow author as a validation error naming
 * the field, not as the INTERNAL_ERROR every unrecognised message collapses to. It is the author
 * who picked that priority or category in `tickets.update_fields`.
 */
import { describe, expect, it } from 'vitest';
import { BoardFieldRuleError } from '../../../../../lib/tickets/boardFieldRules';
import { rethrowAsStandardError } from '../shared';

const ctx = { runId: 'run-1', actionId: 'tickets.update_fields' } as never;

function thrownBy(error: unknown): Record<string, unknown> {
  try {
    rethrowAsStandardError(ctx, error);
  } catch (caught) {
    return caught as Record<string, unknown>;
  }
  throw new Error('rethrowAsStandardError must throw');
}

describe('rethrowAsStandardError', () => {
  it('T313: reports a refused board-owned field as a validation error naming the field', () => {
    const refusal = new BoardFieldRuleError({
      field: 'priority_id',
      message: 'Priority ‘Low’ does not belong to board ‘Service Desk’',
      messageKey: 'features/tickets:errors.boardFields.priorityWrongBoard',
    });

    expect(thrownBy(refusal)).toMatchObject({
      category: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: 'Priority ‘Low’ does not belong to board ‘Service Desk’',
      details: { field: 'priority_id' },
    });
  });

  it('T313: a category refusal names the category field, and an unrelated fault still reads as internal', () => {
    expect(
      thrownBy(
        new BoardFieldRuleError({
          field: 'category_id',
          message: 'Category ‘Hardware’ does not belong to board ‘Service Desk’',
        })
      )
    ).toMatchObject({ category: 'ValidationError', details: { field: 'category_id' } });

    expect(thrownBy(new Error('connection terminated unexpectedly'))).toMatchObject({
      category: 'ActionError',
      code: 'INTERNAL_ERROR',
    });
  });
});
