import type { Knex } from 'knex';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import type { IUser, TemplateAst } from '@alga-psa/types';
import type { TemplateEvaluationResult } from './evaluator';
import { renderEvaluatedTemplateAst } from './react-renderer';
import { localizeTemplateAstForLocale } from './i18nLabels';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { addAbortSignal } from 'node:stream';
import {
  fetchPublicRenderImage,
  MAX_RENDER_IMAGE_BYTES,
  withRenderAssetResolver,
  type RenderAssetFetch,
} from '@alga-psa/core/rendering/isolatedRendering';
import {
  DOCUMENT_PRINT_GEOMETRY_CSS,
  resolveCustomPageCssFromAst,
  type TemplatePreviewSheet,
  type TemplatePrintGeometry,
} from './printSettings';
import { buildPreviewSheetCss, wrapInPreviewSheet } from './previewSheet';
import { PDF_FONT_FACE_CSS } from '../pdf-fonts';
import { StorageProviderFactory } from '@alga-psa/storage';
import { isProductArtifact } from '@alga-psa/storage/productArtifacts';
import type { FileStore } from '@alga-psa/storage';

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface TemplateHtmlDocumentOptions {
  title?: string;
  additionalCss?: string;
  bodyClassName?: string;
  assets?: InlineDocumentImagesOptions;
  /**
   * The recipient's locale. When set, template label keys are resolved against
   * it and the same locale formats numbers, dates and currency — one locale per
   * document, so the frame never disagrees with itself. Literal labels (every
   * customized template) are unaffected.
   */
  locale?: string;
  /**
   * The recipient country's date shape. Separate from the locale on purpose:
   * the country writes the digits (order, separator, 12/24h clock) and the
   * locale only names the months and weekdays, so a UK client of a US MSP reads
   * 30/09/2026 whatever language the document speaks.
   */
  dateFormat?: CountryDateFormat;
  /**
   * Screen preview only: draw the markup on a sheet the size of its printed page (see previewSheet.ts).
   * Never set on a path that produces a PDF.
   */
  previewSheet?: TemplatePreviewSheet;
  /**
   * How this document reaches paper. `document` (the default, and every caller of this function
   * except the work-tag preview) prints onto a page box that carries the margin, so the markup is
   * stripped of its own for print. A `label-cell` template keeps the renderer's root padding —
   * that padding is the label's margin.
   */
  printGeometry?: TemplatePrintGeometry;
}

// ---------------------------------------------------------------------------
// Image inlining
// ---------------------------------------------------------------------------

/**
 * Largest single file inlined as a `data:` URI. Inlined images ride along in the
 * HTML (and, for the portal preview, in a server-action response), and base64
 * adds ~33%, so this stays well below typical request limits. A logo or
 * designer image is a few hundred KB at most; 5 MiB leaves ample headroom for
 * high-resolution letterhead art. Larger files stay as URLs.
 */
export const MAX_INLINED_IMAGE_BYTES = MAX_RENDER_IMAGE_BYTES;

const DOC_VIEW_URL = /^(?:(?:https?:)?\/\/([^/?#\s]+))?\/api\/documents\/view\/([a-f0-9-]+)(?:\?[^\s]*)?$/i;

function ownDocumentFileId(value: string): string | null {
  const match = DOC_VIEW_URL.exec(value);
  if (!match) return null;
  if (!match[1]) return match[2];
  for (const base of [process.env.NEXTAUTH_URL, process.env.APP_URL, process.env.APPLICATION_URL]) {
    try {
      if (base && new URL(base).host.toLowerCase() === match[1].toLowerCase()) return match[2];
    } catch {
      // Invalid configuration does not authorize the host.
    }
  }
  return null;
}

export interface InlineDocumentImagesOptions {
  knex: Knex | Knex.Transaction;
  tenant: string;
  /** A system-triggered render may read the tenant's public logo only. */
  principal: IUser | { userId: string } | 'service';
}

function templateAssetFetch(options?: InlineDocumentImagesOptions): RenderAssetFetch {
  return async (source, limits) => {
    const fileId = ownDocumentFileId(source);
    if (!fileId) return /^https?:\/\//i.test(source) ? fetchPublicRenderImage(source, limits) : null;
    if (!options) return null;
    const { knex, tenant, principal } = options;
    const db = tenantDb(knex, tenant);
    const file = await db.table<FileStore>('external_files').where({ file_id: fileId, is_deleted: false }).first();
    if (!file?.storage_path || isProductArtifact(file) || Number(file.file_size) > limits.maxBytes) return null;
    const contentType = file.mime_type?.toLowerCase();
    if (!contentType || !/^image\/(?:png|jpeg|gif|webp|avif|bmp)$/.test(contentType)) return null;

    const document = await db.table('documents').where({ file_id: fileId }).first('document_id');
    if (!document) return null;
    const logo = await db.table('document_associations').where({
      document_id: document.document_id, entity_type: 'tenant', is_entity_logo: true,
    }).first('document_id');
    let publicLogo = false;
    if (logo) {
      const documentId = document.document_id;
      const [attachment, draft, asset] = await Promise.all([
        db.table('ticket_comment_attachments').where({ document_id: documentId }).first('document_id'),
        db.table('comment_attachment_drafts').where({ document_id: documentId }).first('document_id'),
        db.table('document_associations').where({ document_id: documentId, entity_type: 'asset' }).first('document_id'),
      ]);
      publicLogo = !attachment && !draft && !asset;
    }
    if (!publicLogo) {
      if (principal === 'service') return null;
      const user = 'userId' in principal
        ? await (await import('@alga-psa/users/actions')).findUserByIdForApi(principal.userId, tenant)
        : principal;
      if (!user || user.tenant !== tenant) return null;
      const { getAuthorizedDocumentByFileId } = await import('@alga-psa/documents/actions/documentActions');
      if (!await withTransaction(knex, (trx) => getAuthorizedDocumentByFileId(trx, tenant, user, fileId))) return null;
    }

    limits.signal.throwIfAborted();
    const provider = await StorageProviderFactory.createProvider();
    limits.signal.throwIfAborted();
    const input = addAbortSignal(limits.signal, await provider.getReadStream(file.storage_path));
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of input) {
        size += chunk.length;
        if (size > limits.maxBytes) return null;
        chunks.push(chunk);
      }
      return { bytes: Buffer.concat(chunks, size), contentType };
    } finally {
      input.destroy();
    }
  };
}

export async function resolveDocumentImageDataUrl(url: string, options: InlineDocumentImagesOptions): Promise<string | null> {
  if (!ownDocumentFileId(url)) return null;
  return inlineDocumentImageUrl(url, options);
}

export async function inlineDocumentImageUrl(url: unknown, options: InlineDocumentImagesOptions): Promise<string | null> {
  if (typeof url !== 'string') return null;
  return withRenderAssetResolver({ fetchAsset: templateAssetFetch(options) }, async (resolve) => (await resolve(url)).dataUri);
}

export async function inlineTemplateImageSources<T>(ast: T, options: InlineDocumentImagesOptions): Promise<T> {
  const copy = structuredClone(ast);
  return withRenderAssetResolver({ fetchAsset: templateAssetFetch(options) }, async (resolve) => {
    const walk = async (value: unknown): Promise<void> => {
      if (value === null || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node.type === 'image') {
        const src = node.src as { type?: string; value?: unknown } | undefined;
        if (src?.type === 'literal' && typeof src.value === 'string') src.value = (await resolve(src.value)).dataUri ?? '';
      }
      for (const child of Object.values(node)) await walk(child);
    };
    await walk(copy);
    return copy;
  });
}

export async function renderTemplateWithAssets(
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  renderOptions: Parameters<typeof renderEvaluatedTemplateAst>[2],
  assets?: InlineDocumentImagesOptions,
) {
  const sources: string[] = [];
  const initial = await renderEvaluatedTemplateAst(ast, evaluation, {
    ...renderOptions,
    resolveImageSource(source) {
      sources.push(source);
      return null;
    },
  });
  if (!sources.length) return initial;

  // Capture the actual image expressions evaluated by the renderer, including
  // repeating row scopes. No text value or rich-text HTML participates in this pass.
  return withRenderAssetResolver({ fetchAsset: templateAssetFetch(assets) }, async (resolve) => {
    const resolved = new Map<string, Array<string | null>>();
    for (const source of sources) {
      let uses = resolved.get(source);
      if (!uses) resolved.set(source, uses = []);
      uses.push((await resolve(source)).dataUri);
    }
    const positions = new Map<string, number>();
    return renderEvaluatedTemplateAst(ast, evaluation, {
      ...renderOptions,
      resolveImageSource(source) {
        const index = positions.get(source) ?? 0;
        positions.set(source, index + 1);
        return resolved.get(source)?.[index] ?? null;
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render a template to its body markup + CSS without the surrounding HTML document. Includes the
 * async barcode prepass (server-only; skipped with no library load when there is no barcode node).
 * Used by the document renderer below and by the label batch layer, which composes many fragments
 * into one document.
 */
export const renderTemplateAstFragment = async (
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  options: Pick<TemplateHtmlDocumentOptions, 'locale' | 'dateFormat' | 'assets'> = {}
): Promise<{ html: string; css: string; locale: string | undefined }> => {
  const { ast: localizedAst, locale, t } = await localizeTemplateAstForLocale(ast, options.locale);
  // Barcode prepass: async + server-only (qrcode / bwip-js are dynamically imported, never bundled
  // for the client). Skipped entirely, with no library load, when the template has no barcode node.
  const { renderBarcodeSvgs } = await import('./barcode/prepass.server');
  const barcodes = await renderBarcodeSvgs(localizedAst, evaluation, { locale });
  const { html, css } = await renderTemplateWithAssets(localizedAst, evaluation, {
    barcodes,
    locale,
    dateFormat: options.dateFormat,
    t,
  }, options.assets);
  return { html, css, locale };
};

/**
 * Wrap an already-rendered fragment in its HTML document, with the page geometry the template prints
 * by. Separate from the render so a caller that already holds the fragment (the designer previews,
 * which also hand it to their own status pipeline) does not render the template a second time.
 */
export const buildTemplateHtmlDocument = (
  ast: TemplateAst,
  fragment: { html: string; css: string; locale?: string },
  options: TemplateHtmlDocumentOptions = {}
): string => {
  const { html, css, locale } = fragment;
  const title = escapeHtml(options.title ?? 'Invoice');
  // Custom page size: emit a real @page rule (preferCSSPageSize makes Chromium honour it).
  const customPageCss = resolveCustomPageCssFromAst(ast);
  // The page box carries the margin for every page of a document, so the markup carries none.
  const printGeometryCss = (options.printGeometry ?? 'document') === 'document' ? DOCUMENT_PRINT_GEOMETRY_CSS : null;
  const previewSheetCss = options.previewSheet ? buildPreviewSheetCss(options.previewSheet) : null;
  const additionalCss = [customPageCss, printGeometryCss, options.additionalCss, previewSheetCss].filter(Boolean).join('\n');
  const bodyHtml = options.previewSheet ? wrapInPreviewSheet(html, options.previewSheet) : html;
  const bodyClassName = options.bodyClassName ? ` class="${escapeHtml(options.bodyClassName)}"` : '';

  // When Puppeteer renders HTML via page.setContent(), the page origin is about:blank.
  // Relative URLs (e.g. /api/documents/view/...) cannot resolve without a base href.
  // Use NEXTAUTH_URL so that tenant logo and other API-served images load correctly.
  const baseUrl = process.env.NEXTAUTH_URL || process.env.APP_URL || '';
  const baseTag = baseUrl ? `\n    <base href="${escapeHtml(baseUrl)}" />` : '';

  return `<!doctype html>
<html lang="${escapeHtml(locale ?? 'en')}">
  <head>
    <meta charset="utf-8" />${baseTag}
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
${PDF_FONT_FACE_CSS}
${css}
${additionalCss}
    </style>
  </head>
  <body${bodyClassName}>
${bodyHtml}
  </body>
</html>`;
};

export const renderTemplateAstHtmlDocument = async (
  ast: TemplateAst,
  evaluation: TemplateEvaluationResult,
  options: TemplateHtmlDocumentOptions = {}
): Promise<string> => {
  const fragment = await renderTemplateAstFragment(ast, evaluation, options);
  return buildTemplateHtmlDocument(ast, fragment, options);
};
