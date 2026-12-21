import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const quoteFormPath = path.resolve(
  process.cwd(),
  '../packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx',
);
const quoteDetailPath = path.resolve(
  process.cwd(),
  '../packages/billing/src/components/billing-dashboard/quotes/QuoteDetail.tsx',
);

describe('quote back navigation affordances', () => {
  it('returns from the quote form to where it was opened, else to quotes or quote templates', () => {
    const source = fs.readFileSync(quoteFormPath, 'utf8');

    expect(source).toContain('id="quote-form-back-to-list"');
    expect(source).toContain("backTo={backTo ?? (isTemplate ? 'quoteTemplates' : 'quotes')}");
  });

  it('returns from quote detail to the list it was opened from', () => {
    const source = fs.readFileSync(quoteDetailPath, 'utf8');

    expect(source).toContain('<BackNav id="quote-detail-back" onBack={onBack} backTo={backTo} />');
    expect(source).toContain("backTo = 'quotes'");
  });
});
