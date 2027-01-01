import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const readActionSource = () => readFileSync(path.resolve(__dirname, '../src/actions/quoteActions.ts'), 'utf8');

describe('billing quote authorization kernel contracts', () => {
  const source = readActionSource();

  it('T018 uses the same action guard for reads and transaction-scoped lifecycle commands', () => {
    expect(source).toContain('createQuoteActionAuthorizer');
    expect(source).toContain('runQuoteLifecycleCommand(knex');
    expect(source).toContain("authorize('read', quote)");
    expect(source).toContain('authorize(action, quote)');
  });

  it('T002 retains each successful list decision for serialization', () => {
    expect(source).toContain('projections.set(quote, projected as IQuoteListItem)');
    expect(source).toContain('authorizedPage.data.map((quote) => projections.get(quote)!)');
    expect(source).not.toContain('authorizedPage.data.map(async (quote)');
    expect(source).toContain('total: authorizedPage.total,');
  });
});
