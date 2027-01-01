// TemplateRenderer.tsx
'use client'
import React, { useEffect, useState } from 'react';
// Removed Buffer import - no longer needed client-side
// Use the InvoiceViewModel type definition expected by the renderer
import type { WasmInvoiceViewModel } from '@alga-psa/types';
import type { IInvoiceTemplate } from '@alga-psa/types'; // Keep this for template structure
// Removed getCompiledWasm, executeWasmTemplate, renderLayout imports
// Import the new server action
import { renderTemplateOnServer } from '@alga-psa/billing/actions/invoiceTemplates';
import { PreviewSheetFrame } from '../invoice-designer/preview/PreviewSheetFrame';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TemplateRendererProps {
  template: IInvoiceTemplate | null; // Allow null template
  // Use the correct InvoiceViewModel type for the prop
  invoiceData: WasmInvoiceViewModel | null; // Allow null invoiceData
  /** Real invoice being previewed; renders in its recipient's language. Omit for sample data. */
  invoiceId?: string | null;
  renderOverride?: {
    html: string;
    css: string;
  } | null;
  /**
   * Show the document as the pages it prints as — one sheet per printed page, so a layout with
   * page breaks reads as separate sheets instead of one endless roll. Costs a headless chunking
   * pass on the server, so a surface that only needs the fragment inline leaves it off.
   */
  paginated?: boolean;
  /**
   * Frames the inline fragment when `paginated` is set but the chunking pass could not run
   * (no browser available): the caller's own paper shell, so the fallback still looks like a
   * document rather than loose markup.
   */
  fallbackWrapper?: (fragment: React.ReactNode) => React.ReactNode;
}

export function TemplateRenderer({
  template,
  invoiceData,
  invoiceId = null,
  renderOverride = null,
  paginated = false,
  fallbackWrapper,
}: TemplateRendererProps) {
  const { t } = useTranslation('msp/billing');
  const [renderedHtml, setRenderedHtml] = useState<string | null>(null);
  const [renderedCss, setRenderedCss] = useState<string | null>(null); // Added state for CSS
  const [documentHtml, setDocumentHtml] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const performRender = async () => {
      // Reset state
      setRenderedHtml(null);
      setRenderedCss(null);
      setDocumentHtml(null);
      setError(null);

      if (renderOverride) {
        setRenderedHtml(renderOverride.html);
        setRenderedCss(renderOverride.css);
        setIsLoading(false);
        return;
      }

      if (!template || !invoiceData) {
        // Don't show loading if there's nothing to load
        setIsLoading(false);
        return;
      }

      setIsLoading(true);

      try {
        // Prepare data for the server action, ensuring all numeric fields are numbers
        const processedInvoiceData = {
          ...invoiceData,
          // Convert root-level numeric fields
          subtotal: Number(invoiceData.subtotal || 0),
          tax: Number(invoiceData.tax || 0),
          total: Number(invoiceData.total || 0),
          // Convert item-level numeric fields
          items: invoiceData.items.map(item => ({
            ...item,
            // Convert quantity, unitPrice, and total strings to numbers, defaulting to 0
            quantity: Number(item.quantity || 0),
            unitPrice: Number(item.unitPrice || 0),
            total: Number(item.total || 0)
          }))
        };

        console.log("Processed Invoice Data:", processedInvoiceData);

        // Call the server action with the processed data
        const templateId =
          typeof template.template_id === 'string' && template.template_id.trim().length > 0
            ? template.template_id
            : null;

        const result = await renderTemplateOnServer(templateId, processedInvoiceData, {
          templateAst: (template as any).templateAst ?? null,
          invoiceId,
          paginate: paginated,
        });

        // Expected failures (missing/invalid bindings, template lookup) come
        // back as action errors carrying the evaluator's diagnostic — show
        // that instead of the generic Wasm failure message.
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          setRenderedHtml(null);
          setRenderedCss(null);
          return;
        }

        setRenderedHtml(result.html);
        setRenderedCss(result.css);
        setDocumentHtml(result.documentHtml ?? null);

      } catch (err) {
        console.error("Error rendering invoice template:", err);
        setError(t('templateRenderer.renderFailed', { defaultValue: 'Failed to render template using Wasm.' }));
        setRenderedHtml(null); // Clear on error
        setRenderedCss(null);
      } finally {
        setIsLoading(false);
      }
    };

    performRender();
  }, [template, invoiceData, invoiceId, renderOverride, paginated]); // Rerun effect when template/invoice/override changes

  if (isLoading) {
    return <div>{t('templateRenderer.loading', { defaultValue: 'Loading template preview...' })}</div>; // Or a Skeleton loader
  }

  if (error) {
    return (
      <Alert variant="destructive" className="p-tile rounded">
        <AlertDescription>
          {t('templateRenderer.errorPrefix', { defaultValue: 'Error:' })} {error}
        </AlertDescription>
      </Alert>
    );
  }

  if (renderOverride) {
    return (
      <>
        <style>{renderedCss ?? renderOverride.css}</style>
        <div dangerouslySetInnerHTML={{ __html: renderedHtml ?? renderOverride.html }} />
      </>
    );
  }

  // Initial state or missing data message
  if (!template || !invoiceData) {
      return (
        <div className="text-muted-foreground p-tile border border-[rgb(var(--color-border-300))] bg-muted rounded">
          {t('templateRenderer.empty', { defaultValue: 'Please select an invoice and a template to preview.' })}
        </div>
      );
  }

  // The document drawn as the pages it prints as. Falls back to the inline fragment when the
  // chunking pass could not run — a single roll beats no preview.
  if (paginated && documentHtml) {
    return (
      <PreviewSheetFrame
        html={documentHtml}
        title={t('templateRenderer.frameTitle', { defaultValue: 'Invoice preview' })}
        zoomMode="fit"
        automationId="invoice-preview-pages"
      />
    );
  }

  // Rendered content
  if (renderedHtml !== null && renderedCss !== null) {
    const fragment = (
      <>
        <style>{renderedCss}</style>
        <div dangerouslySetInnerHTML={{ __html: renderedHtml }} />
      </>
    );
    return <>{fallbackWrapper ? fallbackWrapper(fragment) : fragment}</>;
  }

  // Fallback if render hasn't completed but no error/loading (shouldn't usually happen)
  return null;
}
