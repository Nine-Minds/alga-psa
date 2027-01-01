import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUOTE_LIFECYCLE_COMMANDS } from '@alga-psa/shared/lib/quotes/quoteLifecycleCommands';
import {
  isQuoteExternallyViewable,
  QUOTE_EDITABLE_STATUSES,
} from '@alga-psa/shared/lib/quotes/quoteStatusTransitions';

const root = path.resolve(__dirname, '../../../../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

describe('quote lifecycle admission contract', () => {
  it('T018 shares publication, submission and state rules across the write surfaces', () => {
    expect(QUOTE_LIFECYCLE_COMMANDS).toMatchObject({
      send: { status: 'sent', action: 'update' },
      resend: { status: 'sent', action: 'update' },
      submit: { status: 'pending_approval', action: 'update' },
      approve: { status: 'approved', action: 'approve' },
      requestChanges: { status: 'draft', action: 'requestChanges' },
      cancel: { status: 'cancelled', action: 'update' },
      archive: { status: 'archived', action: 'update' },
    });
    for (const file of [
      'packages/billing/src/actions/quoteActions.ts',
      'server/src/lib/api/services/QuoteService.ts',
      'shared/workflow/runtime/actions/businessOperations/crm.ts',
    ]) {
      const source = read(file);
      expect(source).toContain('runQuoteLifecycleCommand(');
      expect(source).toContain('lockQuoteCommand(');
      expect(source).toContain('createQuoteActionAuthorizer(');
    }
    const workflow = read('shared/workflow/runtime/actions/businessOperations/crm.ts');
    expect(workflow).not.toContain('resolveBundleNarrowingRulesSafely');
    expect(workflow).not.toContain('await authorizeQuoteRead(');
  });

  it('T007/T011 defaults unknown statuses to hidden and permits content editing only in draft', () => {
    expect([...QUOTE_EDITABLE_STATUSES]).toEqual(['draft']);
    for (const status of ['sent', 'accepted', 'rejected', 'converted']) {
      expect(isQuoteExternallyViewable({ status })).toBe(true);
      expect(isQuoteExternallyViewable({ status, is_template: true })).toBe(false);
    }
    for (const status of ['draft', 'pending_approval', 'approved', 'cancelled', 'expired', 'superseded', 'archived', 'future']) {
      expect(isQuoteExternallyViewable({ status })).toBe(false);
    }
  });
});
