import { v4 as uuidv4 } from 'uuid';
import { visibilityAudienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { StorageProviderFactory, generateStoragePath, FileStoreModel } from '@alga-psa/storage';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- filing a generated PDF is a documents write; same direct model access as pdfGenerationService
import { Document as DocumentModel, DocumentAssociation } from '@alga-psa/documents/models';
import type { InvoicePdfPrintOptions } from '@alga-psa/types';
import { renderHtmlToPdf } from './labelPdfService';

/**
 * Stamped receipt for an accepted asset checkout (plan 2026-11-09-asset-checkout-parity, S33 / F036).
 *
 * `storeCheckoutAcceptanceReceipt(tenant, decisionId)` renders the receipt PDF (items, full agreement
 * text with version and hash, signer, time, IP, method, tenant) and files it as a document associated
 * with the asset and with the holder. It is the reusable seam S39 (portal acceptance) also calls.
 *
 * Like the quote finalization, it is best-effort and idempotent: it never throws (a PDF failure cannot
 * undo or block the decision), and the filed document carries `source_template_id =
 * checkout-acceptance-receipt:<decisionId>`, checked under a per-decision advisory lock, so a retry
 * returns the existing document instead of filing a second.
 */

const LOG_PREFIX = '[CheckoutAcceptanceReceipt]';
export const CHECKOUT_RECEIPT_TEMPLATE_PREFIX = 'checkout-acceptance-receipt:';
const FOLDER_PATH = '/Assets/Acceptance receipts';

const PRINT_OPTIONS: InvoicePdfPrintOptions = {
  format: 'A4',
  margin: { top: '18mm', right: '16mm', bottom: '18mm', left: '16mm' },
  printBackground: true,
} as InvoicePdfPrintOptions;

export type StoreReceiptResult =
  | { status: 'stored'; documentId: string }
  | { status: 'exists'; documentId: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

export interface CheckoutReceiptView {
  tenantName: string;
  items: Array<{ name: string; tag: string }>;
  agreementText: string;
  agreementVersion: string;
  agreementHash: string;
  signerName: string;
  signerEmail: string;
  holderName: string;
  decidedAt: Date;
  ip: string;
  method: string;
}

export function escapeReceiptHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatReceiptInstantUtc(date: Date): string {
  return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

const METHOD_LABELS: Record<string, string> = {
  email_link: 'Email link',
  portal: 'Client portal',
  msp_marked: 'Marked by MSP',
};

/** Pure: every dynamic value is escaped. */
export function buildCheckoutAcceptanceReceiptHtml(view: CheckoutReceiptView): string {
  const e = escapeReceiptHtml;
  const items = view.items
    .map((item) => `<tr><td>${e(item.name)}</td><td>${e(item.tag)}</td></tr>`)
    .join('');
  const row = (label: string, value: string) => `<tr><th>${e(label)}</th><td>${e(value)}</td></tr>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Acceptance receipt</title>
<style>
  body { font-family: Helvetica, Arial, sans-serif; color: #111; font-size: 12px; line-height: 1.45; }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 14px; margin: 22px 0 6px; }
  table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #ddd; vertical-align: top; }
  th { width: 28%; color: #444; font-weight: 600; }
  .agreement { white-space: pre-wrap; border: 1px solid #ccc; padding: 10px; background: #fafafa; }
  .mono { font-family: Menlo, Consolas, monospace; font-size: 10px; word-break: break-all; }
</style></head><body>
<h1>Acceptance receipt</h1>
<div>${e(view.tenantName)}</div>
<h2>Items accepted</h2>
<table><thead><tr><th>Item</th><th>Tag</th></tr></thead><tbody>${items}</tbody></table>
<h2>Agreement (version ${e(view.agreementVersion)})</h2>
<div class="agreement">${e(view.agreementText)}</div>
<p class="mono">SHA-256: ${e(view.agreementHash)}</p>
<h2>Acceptance</h2>
<table><tbody>
${row('Holder', view.holderName)}
${row('Signed by', view.signerName)}
${row('Signer email', view.signerEmail)}
${row('Accepted at', formatReceiptInstantUtc(view.decidedAt))}
${row('IP address', view.ip)}
${row('Method', METHOD_LABELS[view.method] ?? view.method)}
</tbody></table>
</body></html>`;
}

export interface StoreReceiptDeps {
  knex?: Knex;
  /** Test seam: replaces the headless-browser render. */
  renderPdf?: (html: string) => Promise<Buffer>;
}

async function resolvePdfType(knex: Knex, tenant: string): Promise<{ type_id: string } | { shared_type_id: string } | null> {
  const db = tenantDb(knex, tenant);
  const tenantType = await db.table('document_types').where({ type_name: 'application/pdf' }).first('type_id');
  if (tenantType?.type_id) return { type_id: tenantType.type_id };
  const shared = await knex('shared_document_types').where({ type_name: 'application/pdf' }).first('type_id');
  return shared?.type_id ? { shared_type_id: shared.type_id } : null;
}

async function findReceiptDocument(knex: Knex, tenant: string, decisionId: string): Promise<string | null> {
  const row = await tenantDb(knex, tenant)
    .table('documents')
    .where({ source_template_id: `${CHECKOUT_RECEIPT_TEMPLATE_PREFIX}${decisionId}` })
    .first('document_id');
  return row?.document_id ?? null;
}

async function storeReceipt(knex: Knex, tenant: string, decisionId: string, deps: StoreReceiptDeps): Promise<StoreReceiptResult> {
  const db = tenantDb(knex, tenant);
  const decision = await db.table('acceptance_decisions').where({ decision_id: decisionId }).first();
  if (!decision) return { status: 'skipped', reason: 'decision_not_found' };
  if (decision.decision !== 'accepted') return { status: 'skipped', reason: 'not_accepted' };

  const existing = await findReceiptDocument(knex, tenant, decisionId);
  if (existing) return { status: 'exists', documentId: existing };

  const request = await db.table('acceptance_requests').where({ request_id: decision.request_id }).first();
  const checkout = await db.table('checkouts').where({ acceptance_request_id: decision.request_id }).first();
  if (!request || !checkout || checkout.item_kind !== 'asset') return { status: 'skipped', reason: 'not_an_asset_checkout' };

  const asset = await db.table('assets').where({ asset_id: checkout.item_id }).first('asset_id', 'name', 'asset_tag');
  if (!asset) return { status: 'skipped', reason: 'asset_not_found' };
  const tenantRow = await knex('tenants').where({ tenant }).first('client_name');

  let holderName = '';
  if (request.contact_id) {
    holderName = (await db.table('contacts').where({ contact_name_id: request.contact_id }).first('full_name'))?.full_name ?? '';
  } else if (request.user_id) {
    const user = await db.table('users').where({ user_id: request.user_id }).first('first_name', 'last_name');
    holderName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
  }

  // documents.user_id / created_by are user FKs and a link acceptance has no signed-in user: attribute the
  // receipt to the MSP user who handed the asset out (like quote finalization does).
  const actorUserId: string | null = checkout.checked_out_by ?? request.created_by ?? decision.actor_user_id ?? null;
  if (!actorUserId) return { status: 'skipped', reason: 'no_actor_user' };

  const html = buildCheckoutAcceptanceReceiptHtml({
    tenantName: tenantRow?.client_name ?? '',
    items: [{ name: asset.name ?? '', tag: asset.asset_tag ?? '' }],
    agreementText: request.agreement_text,
    agreementVersion: String(decision.agreement_version ?? request.agreement_version),
    agreementHash: decision.agreement_hash ?? request.agreement_hash,
    signerName: decision.signer_name ?? '',
    signerEmail: decision.signer_email ?? request.recipient_email ?? '',
    holderName,
    decidedAt: new Date(decision.decided_at),
    ip: decision.ip ?? 'unknown',
    method: decision.method,
  });
  const pdf = await (deps.renderPdf ?? ((h: string) => renderHtmlToPdf(h, PRINT_OPTIONS)))(html);

  const fileName = `Acceptance receipt - ${asset.name || asset.asset_tag || 'asset'}.pdf`.replace(/[\\/:*?"<>|]+/g, '-');
  const fileId = uuidv4();
  const storagePath = generateStoragePath(tenant, 'pdfs', `${decisionId}-${fileName}`);
  const provider = await StorageProviderFactory.createProvider();
  const uploaded = await provider.upload(Buffer.from(pdf), storagePath, { mime_type: 'application/pdf' });
  const fileRecord = await FileStoreModel.create(knex, {
    fileId,
    file_name: storagePath.split('/').pop()!,
    original_name: fileName,
    mime_type: 'application/pdf',
    file_size: pdf.length,
    storage_path: uploaded.path,
    uploaded_by_id: actorUserId,
  });
  const type = await resolvePdfType(knex, tenant);

  const filed = await withTransaction(knex, async (trx: Knex.Transaction) => {
    // Serialize per decision; a racing retry finds the winner's document and retires its own file.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
      'alga:checkout-acceptance-receipt',
      `${tenant}:${decisionId}`,
    ]);
    const winner = await findReceiptDocument(trx as unknown as Knex, tenant, decisionId);
    if (winner) return { documentId: winner, created: false };

    const documentId = uuidv4();
    await DocumentModel.insert(trx, {
      type_id: null,
      ...type,
      document_id: documentId,
      document_name: fileName,
      user_id: actorUserId,
      created_by: actorUserId,
      order_number: 0,
      tenant,
      file_id: fileRecord.file_id,
      storage_path: fileRecord.storage_path,
      mime_type: 'application/pdf',
      file_size: fileRecord.file_size,
      folder_path: FOLDER_PATH,
      ...visibilityAudienceColumns(false),
      source_template_id: `${CHECKOUT_RECEIPT_TEMPLATE_PREFIX}${decisionId}`,
    });
    await DocumentAssociation.create(trx, { document_id: documentId, entity_id: asset.asset_id, entity_type: 'asset', tenant });
    if (request.contact_id) {
      await DocumentAssociation.create(trx, { document_id: documentId, entity_id: request.contact_id, entity_type: 'contact', tenant });
    } else if (request.user_id) {
      await DocumentAssociation.create(trx, { document_id: documentId, entity_id: request.user_id, entity_type: 'user', tenant });
    }
    return { documentId, created: true };
  });

  if (!filed.created) {
    try {
      await FileStoreModel.softDelete(knex, fileRecord.file_id, actorUserId);
    } catch {
      logger.warn(`${LOG_PREFIX} Could not retire the duplicate receipt file`, { tenant, decisionId });
    }
    return { status: 'exists', documentId: filed.documentId };
  }
  return { status: 'stored', documentId: filed.documentId };
}

/** Never throws: a receipt failure is logged and returned, never allowed to undo the acceptance. */
export async function storeCheckoutAcceptanceReceipt(
  tenant: string,
  decisionId: string,
  deps: StoreReceiptDeps = {},
): Promise<StoreReceiptResult> {
  try {
    if (deps.knex) return await storeReceipt(deps.knex, tenant, decisionId, deps);
    return await runWithTenant(tenant, async () => {
      const { knex } = await createTenantKnex(tenant);
      return storeReceipt(knex, tenant, decisionId, deps);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`${LOG_PREFIX} Failed to store the acceptance receipt`, { tenant, decisionId, error: message });
    return { status: 'failed', error: message };
  }
}
