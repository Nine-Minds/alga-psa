import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readControllerSource(): string {
  const filePath = path.resolve(__dirname, '../../../lib/api/controllers/ApiQuoteController.ts');
  return fs.readFileSync(filePath, 'utf8');
}

describe('Quote controller authorization parity contract', () => {
  it('T017 admits mutations in the service under the actual action and keeps controller reads projected', () => {
    const source = readControllerSource();
    const service = fs.readFileSync(path.resolve(__dirname, '../../../lib/api/services/QuoteService.ts'), 'utf8');
    expect(source).toContain('private async assertQuoteReadAllowed(');
    expect(source).toContain('private async projectMutationResponse(');
    for (const name of ['update', 'delete', 'addItem', 'updateItem', 'deleteItem', 'reorderItems', 'send',
      'resend', 'remind', 'submitForApproval', 'approve', 'requestChanges', 'cancel', 'archive', 'createRevision', 'convert']) {
      const start = source.indexOf(`  ${name}() {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const next = source.slice(start + 1).search(/^  \w+\(\) \{/m);
      expect(source.slice(start, next < 0 ? undefined : start + next + 1)).not.toContain('assertQuoteReadAllowed(');
    }
    expect(service).toContain("authorizeLockedQuote(trx, context, 'delete'");
    expect(service).toContain("authorizeLockedQuote(trx, context, 'convert'");
    expect(service).toContain('runQuoteLifecycleCommand(knex');
    expect(service).toContain('createQuoteActionAuthorizer(trx, subject');
  });
});
