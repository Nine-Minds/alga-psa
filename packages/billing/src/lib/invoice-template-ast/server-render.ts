import type { Knex } from 'knex';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import type { TemplateAst } from '@alga-psa/types';
import type { TemplateEvaluationResult } from './evaluator';
import { renderEvaluatedTemplateAst } from './react-renderer';
import { localizeTemplateAstForLocale } from './i18nLabels';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import {
  DOCUMENT_PRINT_GEOMETRY_CSS,
  resolveCustomPageCssFromAst,
  type TemplatePreviewSheet,
  type TemplatePrintGeometry,
} from './printSettings';
import { buildPreviewSheetCss, wrapInPreviewSheet } from './previewSheet';
import { PDF_FONT_FACE_CSS } from '../pdf-fonts';
import { StorageProviderFactory, FileStoreModel } from '@alga-psa/storage';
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
  /**
   * When provided, `/api/documents/view/{fileId}` URLs in the rendered HTML
   * are replaced with inline base64 data URIs.  This is required for Puppeteer
   * PDF rendering because Puppeteer has no auth session and cannot fetch
   * protected document images from the API.
   */
  knex?: Knex | Knex.Transaction;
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
export const MAX_INLINED_IMAGE_BYTES = 5 * 1024 * 1024;

// A document view URL: `/api/documents/view/{id}`, with an optional query string such as `?t=...`
// and, when someone pasted the full address, a scheme and host in front.
const DOC_VIEW_URL = String.raw`(?:(?:https?:)?\/\/([^\/?#"'\s()<>]+))?\/api\/documents\/view\/([a-f0-9-]+)(?:\?[^"'\s)]*)?`;
const DOC_VIEW_URL_RE = new RegExp(DOC_VIEW_URL, 'gi');

/** Hosts this app is served from. Only the host counts: a proxy may change the scheme. */
function ownHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const base of [process.env.NEXTAUTH_URL, process.env.APP_URL]) {
    try {
      if (base) hosts.add(new URL(base).host.toLowerCase());
    } catch {
      // A malformed setting names no host.
    }
  }
  return hosts;
}

/** A document URL on another host names that host's file, never one of ours. */
const isOwnDocumentHost = (host: string | undefined, own: Set<string>): boolean =>
  !host || own.has(host.toLowerCase());

export interface InlineDocumentImagesOptions {
  knex: Knex | Knex.Transaction;
  /**
   * When set, files are looked up with this tenant applied explicitly and a row
   * belonging to any other tenant is ignored. `FileStoreModel.findById` scopes
   * by the ambient tenant context rather than by the connection, so callers
   * that run for an untrusted viewer (client portal) must pass this.
   */
  tenant?: string;
  /**
   * What the single-value helpers (inlineDocumentImageUrl,
   * inlineTemplateImageSources) do with a document URL they could not inline.
   * 'keep' (default) leaves the URL. 'drop' blanks it so the renderer omits the
   * image: for a viewer the documents route would refuse (client portal), a
   * kept URL only renders as a broken image after a 403.
   */
  unresolved?: 'keep' | 'drop';
}

/**
 * Find every `/api/documents/view/{fileId}` occurrence in `text` (HTML or any
 * serialized value), relative or on this app's own host, read the file directly
 * from storage, and replace the whole URL with a `data:` URI. Only `image/*`
 * files up to MAX_INLINED_IMAGE_BYTES are inlined; anything else, and any file
 * that cannot be resolved, stays a URL and the reason is logged.
 */
export async function inlineDocumentImageUrls(
  text: string,
  options: InlineDocumentImagesOptions,
): Promise<string> {
  const { knex, tenant } = options;

  // Collect unique file IDs referenced in the text.
  const own = ownHosts();
  const fileIds = new Set<string>();
  for (const [, host, fileId] of text.matchAll(DOC_VIEW_URL_RE)) {
    if (isOwnDocumentHost(host, own)) fileIds.add(fileId);
  }

  if (fileIds.size === 0) return text;

  let provider: Awaited<ReturnType<typeof StorageProviderFactory.createProvider>>;
  try {
    provider = await StorageProviderFactory.createProvider();
  } catch (error) {
    // No storage available: nothing can be inlined, so every URL stays as is.
    logger.warn('[inlineDocumentImageUrls] Storage is not available; no image embedded', { error });
    return text;
  }

  // Resolve each file to a data URI in parallel.
  const replacements = new Map<string, string>();

  await Promise.all(
    Array.from(fileIds).map(async (fileId) => {
      try {
        const image = await readDocumentImage(provider, knex, tenant, fileId);
        if ('dataUrl' in image) {
          replacements.set(fileId, image.dataUrl);
        } else {
          logger.warn('[inlineDocumentImageUrls] Document image not embedded', { fileId, reason: image.reason });
        }
      } catch (error) {
        // The image stays a URL: a screen may still load it, the PDF step leaves it out.
        logger.warn('[inlineDocumentImageUrls] Document image could not be read', { fileId, error });
      }
    }),
  );

  if (replacements.size === 0) return text;

  // Replace all occurrences (including query-string variants like `?t=...`).
  return text.replace(
    DOC_VIEW_URL_RE,
    (fullMatch, host: string | undefined, id: string) =>
      (isOwnDocumentHost(host, own) ? replacements.get(id) : undefined) ?? fullMatch,
  );
}

/**
 * Inline the tenant's images into a preview document, the way the PDF path inlines them.
 *
 * The preview is chunked into pages by the same pooled Chromium the PDF is printed by, and that
 * browser is launched with no route to the app (ISOLATED_RENDERER_BROWSER_ARGS black-holes its
 * egress). So a logo left as a `/api/documents/view/...` URL loads for nobody but the author's own
 * iframe, and the sheets get chunked around a header shorter than the one that prints. An
 * un-inlined preview still beats no preview, so a failure here degrades rather than throws.
 */
export const inlinePreviewDocumentImages = async (html: string): Promise<string> => {
  try {
    const { createTenantKnex } = await import('@alga-psa/db');
    const { knex } = await createTenantKnex();
    return await inlineDocumentImageUrls(html, { knex });
  } catch {
    return html;
  }
};

// A value that is, in its entirety, a document view URL (optionally `?t=...`).
const WHOLE_DOC_VIEW_URL_RE = new RegExp(`^${DOC_VIEW_URL}$`, 'i');

/** The file id when the whole value is a document view URL of this app, else null. */
function ownDocumentFileId(value: unknown): string | null {
  const match = typeof value === 'string' ? WHOLE_DOC_VIEW_URL_RE.exec(value) : null;
  return match && isOwnDocumentHost(match[1], ownHosts()) ? match[2] : null;
}

type StorageProvider = Awaited<ReturnType<typeof StorageProviderFactory.createProvider>>;

/**
 * Reads one stored file as a `data:image/...` URI. Returns the reason when the file is not inlinable
 * (missing, deleted, another tenant's, not an image, too large); storage and database errors throw.
 */
async function readDocumentImage(
  provider: StorageProvider,
  knex: Knex | Knex.Transaction,
  tenant: string | undefined,
  fileId: string,
): Promise<{ dataUrl: string } | { reason: string }> {
  // LEVERAGE: friction file-store-ambient-tenant — FileStoreModel.findById scopes by ambient
  // tenant context (AsyncLocalStorage), not by the connection/caller's tenant, so untrusted-viewer
  // paths must bypass it and query tenantDb(knex, tenant) directly. A tenant-explicit variant belongs in the model.
  const file = tenant
    ? await tenantDb(knex, tenant)
        .table<FileStore>('external_files')
        .where({ file_id: fileId, is_deleted: false })
        .first()
    : await FileStoreModel.findById(knex, fileId);
  if (!file?.storage_path || isProductArtifact(file)) return { reason: 'file not found' };
  if (tenant && file.tenant !== tenant) return { reason: 'file not found' };

  const mime = (file.mime_type || '').toLowerCase();
  if (!mime.startsWith('image/')) return { reason: `not an image (${mime || 'no type'})` };
  if (Number(file.file_size) > MAX_INLINED_IMAGE_BYTES) return { reason: `larger than ${MAX_INLINED_IMAGE_BYTES} bytes` };

  const buffer = await provider.download(file.storage_path);
  // file_size is metadata; re-check the bytes actually read.
  if (buffer.length > MAX_INLINED_IMAGE_BYTES) return { reason: `larger than ${MAX_INLINED_IMAGE_BYTES} bytes` };
  return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}` };
}

/**
 * Resolves a value that is entirely this app's `/api/documents/view/{id}` URL to a `data:` URI for `tenant`.
 * Returns null when the file is legitimately not inlinable (missing, another tenant's, not an image,
 * too large) and throws when storage or the database fails, so callers can tell an outage apart
 * from a missing file.
 */
export async function resolveDocumentImageDataUrl(
  url: string,
  options: { knex: Knex | Knex.Transaction; tenant: string },
): Promise<string | null> {
  const fileId = ownDocumentFileId(url);
  if (!fileId) {
    throw new Error(`Not a document view URL: ${url}`);
  }
  const provider = await StorageProviderFactory.createProvider();
  const image = await readDocumentImage(provider, options.knex, options.tenant, fileId);
  return 'dataUrl' in image ? image.dataUrl : null;
}

/**
 * Inline a single image URL field. Only a value that is *entirely* this app's
 * `/api/documents/view/{id}` URL is touched; anything else is returned as is.
 *
 * Use this (not inlineDocumentImageUrls) for data a viewer can influence:
 * callers pick the specific MSP-authored fields to inline, so text such as a
 * client name or address containing a document URL is never resolved.
 */
export async function inlineDocumentImageUrl<T>(
  url: T,
  options: InlineDocumentImagesOptions,
): Promise<T | string | null> {
  if (typeof url !== 'string' || !ownDocumentFileId(url)) return url;
  let inlined: string = url;
  try {
    inlined = await inlineDocumentImageUrls(url, options);
  } catch {
    // Treated as unresolved below.
  }
  if (inlined === url && options.unresolved === 'drop') return null;
  return inlined;
}

/**
 * Inline the `src` of every image node in a template AST whose `src` is a
 * literal document URL (what DocumentImagePickerWidget writes). No other
 * string in the AST is touched. Returns a copy; the input is not mutated.
 */
export async function inlineTemplateImageSources<T>(
  ast: T,
  options: InlineDocumentImagesOptions,
): Promise<T> {
  const pending: Array<() => Promise<void>> = [];

  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = walk(child);
    }
    if (copy.type === 'image') {
      const src = copy.src as { type?: string; value?: unknown } | undefined;
      if (src && src.type === 'literal' && ownDocumentFileId(src.value)) {
        const literal = { ...src };
        copy.src = literal;
        pending.push(async () => {
          // A dropped image becomes an empty src, which the renderer omits.
          literal.value = (await inlineDocumentImageUrl(src.value, options)) ?? '';
        });
      }
    }
    return copy;
  };

  const result = walk(ast) as T;
  await Promise.all(pending.map((run) => run()));
  return result;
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
  options: Pick<TemplateHtmlDocumentOptions, 'locale' | 'dateFormat'> = {}
): Promise<{ html: string; css: string; locale: string | undefined }> => {
  const { ast: localizedAst, locale, t } = await localizeTemplateAstForLocale(ast, options.locale);
  // Barcode prepass: async + server-only (qrcode / bwip-js are dynamically imported, never bundled
  // for the client). Skipped entirely, with no library load, when the template has no barcode node.
  const { renderBarcodeSvgs } = await import('./barcode/prepass.server');
  const barcodes = await renderBarcodeSvgs(localizedAst, evaluation, { locale });
  const { html, css } = await renderEvaluatedTemplateAst(localizedAst, evaluation, {
    barcodes,
    locale,
    dateFormat: options.dateFormat,
    t,
  });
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
  const renderedHtml = buildTemplateHtmlDocument(ast, fragment, options);

  // Inline document images as base64 so Puppeteer can render them without auth.
  if (options.knex) {
    return inlineDocumentImageUrls(renderedHtml, { knex: options.knex });
  }

  return renderedHtml;
};

