// TemplateRenderer.tsx
'use client'
import React, { useEffect, useState } from 'react';
import type { IInvoiceTemplate, RenderOutput, WasmInvoiceViewModel } from '@alga-psa/types';
import { renderTemplateOnServer } from '@alga-psa/billing/actions/invoiceTemplates';
import { buildRenderDocument } from '../../lib/invoice-template-ast/renderDocument';
import { PreviewSheetFrame } from '../invoice-designer/preview/PreviewSheetFrame';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TemplateRendererProps {
  template: IInvoiceTemplate | null;
  invoiceData: WasmInvoiceViewModel | null;
  /** Load the selected template by ID on the server. */
  useStoredTemplate?: boolean;
  /** Real invoice being previewed; renders in its recipient's language. Omit for sample data. */
  invoiceId?: string | null;
  renderOverride?: {
    html: string;
    css: string;
  } | null;
  /**
   * Show the document as the pages it prints as — one sheet per printed page, so a layout with
   * page breaks reads as separate sheets instead of one endless roll. Costs a headless chunking
   * pass on the server. Leave it off for a continuous sheet.
   */
  paginated?: boolean;
  /**
   * Wraps the continuous preview when the chunking pass could not run
   * (no browser available): the caller's own paper shell, so the fallback still looks like a
   * document rather than loose markup.
   */
  fallbackWrapper?: (fragment: React.ReactNode) => React.ReactNode;
}

export function TemplateRenderer({
  template,
  invoiceData,
  useStoredTemplate = false,
  invoiceId = null,
  renderOverride = null,
  paginated = false,
  fallbackWrapper,
}: TemplateRendererProps) {
  const { t } = useTranslation('msp/billing');
  const [rendered, setRendered] = useState<RenderOutput | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const performRender = async () => {
      // Reset state
      setRendered(null);
      setError(null);

      if (renderOverride) {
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

        // Call the server action with the processed data
        const templateId =
          typeof template.template_id === 'string' && template.template_id.trim().length > 0
            ? template.template_id
            : null;

        const result = await renderTemplateOnServer(templateId, processedInvoiceData, {
          ...(useStoredTemplate ? {} : { templateAst: template.templateAst ?? null }),
          invoiceId,
          paginate: paginated,
        });

        // Expected failures (missing/invalid bindings, template lookup) come
        // back as action errors carrying the evaluator's diagnostic — show
        // that instead of the generic Wasm failure message.
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          return;
        }

        setRendered(result);

      } catch (err) {
        console.error("Error rendering invoice template:", err);
        setError(t('templateRenderer.renderFailed', { defaultValue: 'Failed to render template using Wasm.' }));
      } finally {
        setIsLoading(false);
      }
    };

    performRender();
  }, [template, invoiceData, invoiceId, renderOverride, paginated, useStoredTemplate]); // Rerun effect when template/invoice/override changes

  if (isLoading) {
    return <div>{t('templateRenderer.loading', { defaultValue: 'Loading template preview...' })}</div>; // Or a Skeleton loader
  }

  if (error) {
    return (
      <Alert variant="destructive" className="p-4 rounded">
        <AlertDescription>
          {t('templateRenderer.errorPrefix', { defaultValue: 'Error:' })} {error}
        </AlertDescription>
      </Alert>
    );
  }

  // Initial state or missing data message
  if (!renderOverride && (!template || !invoiceData)) {
    return (
      <div className="text-muted-foreground p-4 border border-[rgb(var(--color-border-300))] bg-muted rounded">
        {t('templateRenderer.empty', { defaultValue: 'Please select an invoice and a template to preview.' })}
      </div>
    );
  }

  const fragment = renderOverride ?? rendered;
  if (!fragment) return null;

  const title = t('templateRenderer.frameTitle', { defaultValue: 'Invoice preview' });
  const documentHtml = paginated && !renderOverride ? rendered?.documentHtml : null;
  const frame = (
    <PreviewSheetFrame
      html={documentHtml || buildRenderDocument(fragment, {
        title,
        additionalCss: 'body { margin: 0; display: flow-root; }',
      })}
      title={title}
      zoomMode="fit"
      fitContent={!documentHtml}
      automationId={documentHtml ? 'invoice-preview-pages' : 'invoice-preview-document'}
    />
  );
  return <>{!documentHtml && !renderOverride && fallbackWrapper ? fallbackWrapper(frame) : frame}</>;
}
