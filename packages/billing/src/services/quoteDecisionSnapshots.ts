import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { IQuote, TemplateAst } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { mapLoadedQuoteToViewModel, type QuoteRenderViewModel } from '../lib/adapters/quoteAdapters';
import type { QuoteAcceptanceDetails } from '../lib/quoteAcceptance';
import { resolveQuoteTemplateAst } from '../lib/quote-template-ast/templateSelection';
import { attachQuoteLineImages } from './quoteLineImageService';
import {
  hashQuoteDecisionSnapshot, isQuoteDecisionSnapshotIntact, QUOTE_DECISION_SNAPSHOT_VERSION,
} from '../lib/quoteDecisionSnapshotIntegrity';
import { loadLivePublicQuoteContent, loadPublicQuoteImages, type PublicQuoteView } from './publicQuoteView';

export interface QuoteDecisionSnapshot {
  view: PublicQuoteView;
  images: Record<string, string>;
  agreement: { version: string | null; text: string | null; hash: string | null };
  pdf: {
    viewModel: QuoteRenderViewModel;
    templateAst: TemplateAst;
    templateId: string | null;
  };
}

export async function captureQuoteDecisionSnapshot(
  trx: Knex.Transaction, tenant: string, quote: IQuote, acceptance: QuoteAcceptanceDetails | null,
  agreement: QuoteDecisionSnapshot['agreement'],
) {
  const publicContent = await loadLivePublicQuoteContent(trx, tenant, quote.quote_id);
  if (!publicContent) throw new Error('Cannot capture decided quote content');
  const images = await loadPublicQuoteImages(trx, tenant, publicContent);
  const { templateAst, templateId, standardCode } = await resolveQuoteTemplateAst(trx, tenant, quote);
  const viewModel = await mapLoadedQuoteToViewModel(trx, tenant, quote, { acceptance });
  await attachQuoteLineImages(trx, tenant, viewModel, templateAst);
  const content: QuoteDecisionSnapshot = {
    view: publicContent.view, images, agreement, pdf: { viewModel, templateAst, templateId: templateId ?? standardCode ?? null },
  };
  // Hash the same JSON representation that PostgreSQL stores, including ISO dates.
  const json = JSON.stringify(content);
  return {
    snapshot_id: randomUUID(),
    snapshot_version: QUOTE_DECISION_SNAPSHOT_VERSION,
    snapshot_content: json,
    snapshot_hash: hashQuoteDecisionSnapshot(JSON.parse(json)),
  };
}

export async function loadQuoteDecisionSnapshot(
  conn: Knex | Knex.Transaction, tenant: string, quoteId: string,
): Promise<{ kind: 'legacy' } | { kind: 'snapshot'; content: QuoteDecisionSnapshot; rejectionReason: string | null }> {
  const row = await tenantDb(conn, tenant).table('quote_decisions').where({ quote_id: quoteId })
    .orderBy('decided_at', 'desc').orderBy('decision_id', 'desc')
    .first('snapshot_id', 'snapshot_version', 'snapshot_content', 'snapshot_hash', 'decision', 'comment');
  if (!row?.snapshot_id) return { kind: 'legacy' };
  if (!isQuoteDecisionSnapshotIntact(row.snapshot_version, row.snapshot_content, row.snapshot_hash)) {
    throw new Error('Quote decision snapshot is invalid');
  }
  return {
    kind: 'snapshot',
    content: row.snapshot_content,
    rejectionReason: row.decision === 'rejected' ? row.comment ?? null : null,
  };
}
