'use client';

import React, { useEffect, useState } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { FileText } from 'lucide-react';
import type { IQuoteDocumentTemplate } from '@alga-psa/types';
import { renderQuotePreview, updateQuote } from '../../../actions/quoteActions';
import { PreviewSheetFrame } from '../../invoice-designer/preview/PreviewSheetFrame';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

interface QuotePreviewPanelProps {
  quoteId: string | null;
  templates: IQuoteDocumentTemplate[];
  /** The currently-persisted template_id on the quote (if any). */
  selectedTemplateId?: string | null;
  /** The quote is past draft, so its layout can no longer change. */
  layoutLocked?: boolean;
  onDownload?: () => Promise<void>;
  onOpen?: () => void;
}

const QuotePreviewPanel: React.FC<QuotePreviewPanelProps> = ({
  quoteId,
  templates,
  selectedTemplateId: initialTemplateId,
  layoutLocked = false,
  onDownload,
  onOpen,
}) => {
  const { t } = useTranslation('msp/quotes');
  const [previewHtml, setPreviewHtml] = useState<{ html: string; css: string; documentHtml?: string } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isActionLoading, setIsActionLoading] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const containerRef = React.useRef<HTMLDivElement>(null);

  // Local template selection — initialised from the quote's persisted value.
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(initialTemplateId || '');

  // Effective template: fall back to first template when nothing is selected.
  const effectiveTemplateId =
    selectedTemplateId && templates.some((t) => t.template_id === selectedTemplateId)
      ? selectedTemplateId
      : templates[0]?.template_id ?? '';

  // Reset local selection when a different quote is selected.
  useEffect(() => {
    setSelectedTemplateId(initialTemplateId || '');
  }, [quoteId, initialTemplateId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, []);

  useEffect(() => {
    const loadPreview = async () => {
      if (!quoteId) {
        setPreviewHtml(null);
        return;
      }

      setIsLoading(true);
      setError(null);
      setPreviewHtml(null);

      try {
        const result = await renderQuotePreview(
          quoteId,
          effectiveTemplateId || undefined,
          // Drawn as the pages it prints as, so a layout with page breaks is read as sheets.
          { paginate: true },
        );
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new Error(getErrorMessage(result));
        }
        setPreviewHtml(result as { html: string; css: string; documentHtml?: string });
      } catch (err) {
        console.error('Error loading quote preview:', err);
        setError(t('quotePreview.errors.load', {
          defaultValue: 'Failed to load preview',
        }));
      } finally {
        setIsLoading(false);
      }
    };

    void loadPreview();
  }, [quoteId, effectiveTemplateId]);

  const handleTemplateChange = async (templateId: string) => {
    setSelectedTemplateId(templateId);

    // Persist the selection to the quote.
    if (quoteId) {
      try {
        const result = await updateQuote(quoteId, { template_id: templateId || null } as any);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new Error(getErrorMessage(result));
        }
      } catch {
        // Non-blocking — the preview will still reflect the selection.
      }
    }
  };

  const handleAction = async (
    action: () => Promise<void>,
    actionName: string,
    errorMessage: string,
  ) => {
    setIsActionLoading(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      console.error(`Error ${actionName}:`, err);
      setError(errorMessage);
    } finally {
      setIsActionLoading(false);
    }
  };

  const baseWidth = 794; // A4 width in px at 96dpi
  const baseHeight = 1123;
  const scale = containerWidth > 0 ? Math.min(containerWidth / baseWidth, 1) : 1;

  if (!quoteId) {
    return (
      <Card className="h-full">
        <div className="p-card flex items-center justify-center h-64 text-muted-foreground">
          <div className="text-center">
            <FileText className="h-12 w-12 mx-auto mb-head text-muted-foreground" />
            <p>{t('quotePreview.empty.selectQuote', { defaultValue: 'Select a quote to preview' })}</p>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className="h-full">
      <div className="p-card" ref={containerRef}>
        <div className="mb-block">
          <h3 className="text-lg font-semibold mb-head">
            {t('quotePreview.title', { defaultValue: 'Quote preview' })}
          </h3>
          <CustomSelect
            id="quote-preview-layout-select"
            disabled={layoutLocked}
            options={templates.map((template) => ({
              value: template.template_id,
              label: `${template.name}${template.isStandard ? ` (${t('common.badges.standard', { defaultValue: 'Standard' })})` : ''}`,
            }))}
            value={effectiveTemplateId}
            onValueChange={(value) => void handleTemplateChange(value)}
            placeholder={t('quotePreview.placeholders.selectLayout', { defaultValue: 'Select quote layout...' })}
          />
        </div>

        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription className="text-sm">{error}</AlertDescription>
          </Alert>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center h-64">
            <LoadingIndicator
              text={t('quotePreview.loading', { defaultValue: 'Loading preview...' })}
              spinnerProps={{ size: 'sm' }}
            />
          </div>
        ) : previewHtml ? (
          <>
            <div className="flex flex-wrap gap-toolbar mb-head">
              {onOpen && (
                <Button
                  id="quote-preview-open"
                  variant="outline"
                  onClick={onOpen}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('quotePreview.actions.openQuote', { defaultValue: 'Open quote' })}
                </Button>
              )}
              {onDownload && (
                <Button
                  id="quote-preview-download-pdf"
                  onClick={() => handleAction(
                    onDownload,
                    'download PDF',
                    t('quotePreview.errors.downloadPdf', {
                      defaultValue: 'Failed to download PDF. Please try again.',
                    }),
                  )}
                  disabled={isActionLoading}
                  className="flex-1"
                >
                  {t('common.actions.downloadPdf', { defaultValue: 'Download PDF' })}
                </Button>
              )}
            </div>

            <div className="mb-block max-h-[80vh] overflow-y-auto overflow-x-auto">
              {previewHtml.documentHtml ? (
                <PreviewSheetFrame
                  html={previewHtml.documentHtml}
                  title={t('quotePreview.title', { defaultValue: 'Quote preview' })}
                  zoomMode="fit"
                  automationId="quote-preview-pages"
                />
              ) : (
                // A single roll beats no preview when the chunking pass could not run.
                <div
                  style={{
                    zoom: scale,
                    width: `${baseWidth}px`,
                    transition: 'zoom 0.2s ease-out',
                    colorScheme: 'light',
                    backgroundColor: 'white',
                    color: 'black',
                  }}
                >
                  <style dangerouslySetInnerHTML={{ __html: previewHtml.css }} />
                  <div dangerouslySetInnerHTML={{ __html: previewHtml.html }} />
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="text-muted-foreground text-center h-64 flex items-center justify-center">
            {t('quotePreview.empty.unavailable', {
              defaultValue: 'Could not display preview. Data might be missing.',
            })}
          </div>
        )}
      </div>
    </Card>
  );
};

export default QuotePreviewPanel;
