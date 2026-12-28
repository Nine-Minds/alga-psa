/**
 * Label PDF API Route (session-authenticated; the composition root for label printing)
 * POST /api/labels/pdf — render one or more records as a label PDF (one label per page, or n-up).
 *
 * Body: { labelClass?, labels: [{ labelClass?, recordId, linkedAssetId?, locationId? }], templateId?, templateCode?,
 *         layout?, overrides?, productContext? }
 *   labelClass: default for subjects that name none; a subject's own labelClass wins. A subject with no
 *     class at all is a 400. Labels of several classes print in ONE PDF in request order (C6 bulk print);
 *     templateId/overrides are then a 400. `ids` / `items` are not accepted (400).
 *   templateId: a tenant custom work-tag template id or a standard code (supersedes templateCode).
 *   labels: one label per subject, in order. The same ticket may appear several times with different
 *     `linkedAssetId` picks (ticket-work-tag only; dropped silently for other classes), and the same product
 *     several times for a quantity, each with its own `locationId` (product-identity only, likewise dropped).
 *   productContext: { salesOrderId? | transferId? } — where a product print comes from, for the optional
 *     "For" line. Product-only batches, one origin at most, else 400.
 *   overrides: only when the request names exactly one distinct recordId, else 400.
 *   layout: omit it to print one label per page at the size the templates declare (any thermal label size);
 *     an explicit layout is used as given, including its refusal to clip a template that is too big for it.
 * Unreadable records rule: a subject whose record is unreadable is skipped and counted PER SUBJECT in the
 * X-Label-Skipped response header; if no unique record is readable the response is the same uniform 404 for
 * every caller and every request shape.
 * 422: { error, failures?: LabelPrintFailure[], code? } — all-or-nothing; `failures` lists every record that
 *      cannot print with the requested template, with a `suggestedTemplateCode` where one exists. `code` is
 *      the machine-readable refusal reason ('template-size-mismatch' when the layout is smaller than the
 *      template's own label size), so a client never matches on the message text.
 *
 * Modelled on the sales-order document route: it lives under /api (NOT /api/v1, the API-key
 * namespace), is on the middleware API-key skip-list so the browser session cookie reaches it, and
 * authenticates in-handler with withAuth. It lives in the server app because it must see the record
 * owners (tickets, assets, inventory) AND the renderer (billing), which may not import each other.
 *
 * QR content is not a secret: it is the canonical recordUrl, or — on a product label only — the product's
 * own SKU. Authorization is enforced by the providers BEFORE anything renders, and every denial looks like
 * "not found".
 */

import { AuthenticationError, withAuth } from '@alga-psa/auth';
import {
  LabelLayoutError,
  LabelRenderError,
  renderLabelBatchPdf,
  resolveLabelTemplateForTenant,
} from '@alga-psa/billing/services';
import { getTicketLinkedAssetLabelParts } from '@alga-psa/assets/lib/ticketLinkedAssetLabels';
import { assetLabelViewModelProvider } from '@alga-psa/assets/lib/labelViewModelProvider';
import { stockUnitLabelViewModelProvider } from '@alga-psa/inventory/lib/labelViewModelProvider';
import { rmaLabelViewModelProvider } from '@alga-psa/inventory/lib/rmaLabelViewModelProvider';
import { productLabelViewModelProvider } from '@alga-psa/inventory/lib/productLabelViewModelProvider';
import { getProductLabelPrintParts } from '@alga-psa/inventory/lib/productLabelPrintContext';
import { ticketLabelViewModelProvider } from '@alga-psa/tickets/lib/labelViewModelProvider';
import { stagingContainerLabelViewModelProvider } from '@alga-psa/projects/lib/stagingLabelViewModelProvider';
import { BarcodeError } from '@alga-psa/billing/lib/invoice-template-ast/barcode/constraints';
import { getServerLocale, getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { IUser, LabelClass, LabelViewModelProvider } from '@alga-psa/types';

import { printLabels, type PrintLabelsDeps } from '../../../../lib/labels/printLabels';

// C1 ships providers for ticket, asset and stock unit; C6 adds project staging boxes, C5 the RMA tag and
// alga-2026-0003522 the catalog product. project / project-task have no label class yet
// (see ee/docs/plans/2026-10-20-label-rendering-foundation).
const PROVIDERS: Record<LabelClass, LabelViewModelProvider> = {
  'ticket-work-tag': ticketLabelViewModelProvider,
  'asset-identity': assetLabelViewModelProvider,
  'stock-unit-identity': stockUnitLabelViewModelProvider,
  'staging-container': stagingContainerLabelViewModelProvider,
  'rma-work-tag': rmaLabelViewModelProvider,
  'product-identity': productLabelViewModelProvider,
};

const depsFor = (principal: IUser): PrintLabelsDeps => ({
  providers: PROVIDERS,
  renderPdf: async (tenant, items, layout, { baseUrl }) => {
    const locale = await getServerLocale();
    const { t } = await getServerTranslation(locale, 'documents');
    return renderLabelBatchPdf(tenant, items, layout, {
      principal,
      locale,
      missingImageText: (name) =>
        name
          ? String(t('labels.worksheet.imageNotIncludedNamed', { defaultValue: '[Image not included: {{name}}]', name }))
          : String(t('labels.worksheet.imageNotIncluded', { defaultValue: '[Image not included]' })),
      baseUrl,
    });
  },
  phoneExtensionLabel: async () => {
    const { t } = await getServerTranslation(await getServerLocale(), 'common');
    return String(t('common:phone.extension', { defaultValue: 'ext.' }));
  },
  resolveTemplate: (tenant, labelClass, templateId) => resolveLabelTemplateForTenant(tenant, labelClass, templateId),
  getLinkedAssetParts: async (context, subjects) => {
    const locale = await getServerLocale();
    const { t } = await getServerTranslation(locale, 'documents');
    return getTicketLinkedAssetLabelParts(context, subjects, {
      formatCpuCoreCount: (count) =>
        String(t('labels.worksheet.cpuCoreCount', {
          count,
          defaultValue: count === 1 ? '{{count}} core' : '{{count}} cores',
        })),
    });
  },
  getProductLabelParts: (context, subjects, productContext) =>
    getProductLabelPrintParts(context, subjects, productContext),
  describeClientError: (error) => {
    if (error instanceof LabelRenderError) {
      return { message: error.message, failures: error.failures };
    }
    if (error instanceof LabelLayoutError) {
      return {
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.errorCode ? { errorCode: error.errorCode } : {}),
      };
    }
    if (error instanceof BarcodeError) {
      return { message: error.message };
    }
    return null;
  },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const printLabelsAuthenticated = withAuth(
  async (user, { tenant }, body: Record<string, unknown>, baseUrl: string) =>
    printLabels(depsFor(user), { user, tenant, baseUrl }, body as never)
);

export async function POST(request: Request) {
  // Content-Type JSON forces a CORS preflight for cross-site callers (no ambient-cookie CSRF).
  if (!(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    return json(415, { error: 'Content-Type must be application/json.' });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'Invalid JSON body.' });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return json(400, { error: 'Invalid request body.' });
  }

  const baseUrl = process.env.NEXTAUTH_URL;
  if (!baseUrl) {
    return json(500, { error: 'The application URL is not configured.' });
  }

  try {
    const result = await printLabelsAuthenticated(body as Record<string, unknown>, baseUrl);
    if (!result.ok) {
      return json(result.status, {
        error: result.message,
        ...(result.failures ? { failures: result.failures } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      });
    }
    return new Response(new Uint8Array(result.pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="labels.pdf"',
        'Cache-Control': 'no-store',
        'X-Label-Count': String(result.labels),
        // Only a count: never which records were skipped or why.
        'X-Label-Skipped': String(result.skipped),
        // Sheets the batch consumed: a worksheet flows across pages, so this can exceed the label count.
        'X-Label-Sheets': String(result.sheets),
        // Description images that could not be embedded; each one is marked on the printed worksheet.
        'X-Label-Missing-Images': String(result.missingImages),
        // Description images that could not be read from storage; each one is marked on the printed worksheet.
        'X-Label-Unavailable-Images': String(result.unavailableImages),
      },
    });
  } catch (error) {
    if (error instanceof AuthenticationError) {
      return json(401, { error: 'Not authenticated.' });
    }
    return json(500, { error: 'Failed to generate labels.' });
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
