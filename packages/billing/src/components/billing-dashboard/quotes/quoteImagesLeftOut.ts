import { toast } from 'react-hot-toast';
import type { IQuote } from '@alga-psa/types';
import { QUOTE_ACTIVITY_TYPES } from '../../../lib/quoteActivityTypes';

type Translate = (key: string, options: Record<string, unknown>) => string;

/** After a send: say which lines went out without their picture. The quote's activity list keeps it too. */
export function warnAboutImagesLeftOut(quote: Pick<IQuote, 'quote_activities'>, t: Translate): void {
  const lines = quote.quote_activities
    ?.filter((activity) => activity.activity_type === QUOTE_ACTIVITY_TYPES.imagesLeftOut)
    .at(-1)?.metadata?.lines;
  if (!Array.isArray(lines) || lines.length === 0) return;
  toast(t('quoteForm.notices.imagesLeftOut', {
    defaultValue: 'The quote was sent without a picture for: {{lines}}',
    lines: lines.join(', '),
  }), { duration: 8000 });
}
