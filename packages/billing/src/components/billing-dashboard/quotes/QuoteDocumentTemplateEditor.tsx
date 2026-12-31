'use client';

import React, { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Editor } from '@monaco-editor/react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader } from '@alga-psa/ui/components/Card';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DesignerFocusSurface, DesignerFocusToggle } from '@alga-psa/ui/components/designer';
import { useDesignerFocusPreference } from '@alga-psa/user-composition/hooks/useDesignerFocusPreference';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { TEMPLATE_AST_VERSION, type IQuoteDocumentTemplate, type QuoteViewModel } from '@alga-psa/types';
import { getQuoteForRendering, listQuotes } from '../../../actions/quoteActions';
import { getQuoteDocumentTemplate, saveQuoteDocumentTemplate } from '../../../actions/quoteDocumentTemplates';
import { runAuthoritativeQuoteTemplatePreview } from '../../../actions/quoteTemplatePreview';
import { getTenantBrandingForDocumentPreview } from '../../../actions/tenantBrandingPreview';
import { getStandardQuoteTemplateAstByCode } from '../../../lib/quote-template-ast/standardTemplates';
import { DesignerShell } from '../../invoice-designer/DesignerShell';
import { DESIGNER_AREA_MIN_HEIGHT, useFitToAvailableHeight } from '../../invoice-designer/useFitToAvailableHeight';
import TransformsWorkspace from '../../invoice-designer/transforms/TransformsWorkspace';
import { useInvoiceDesignerStore } from '../../invoice-designer/state/designerStore';
import {
  exportWorkspaceToTemplateAst,
  exportWorkspaceToTemplateAstJson,
  importTemplateAstToWorkspace,
} from '../../invoice-designer/ast/workspaceAst';
import {
  createInitialPreviewSessionState,
  previewSessionReducer,
  type PreviewSessionState,
  type PreviewSourceKind,
} from '../../invoice-designer/preview/previewSessionState';
import {
  derivePreviewPipelineDisplayStatuses,
  hasRenderablePreviewOutput,
  hasValidPreviewSelectionForSource,
} from '../../invoice-designer/preview/previewStatus';
import type { PreviewPipelinePhaseStatus } from '../../invoice-designer/preview/previewSessionState';
import {
  DEFAULT_QUOTE_PREVIEW_SAMPLE_ID,
  getQuotePreviewSampleScenarioById,
  QUOTE_PREVIEW_SAMPLE_SCENARIOS,
} from '../../invoice-designer/preview/quoteSampleScenarios';
import { translateSampleScenario } from '../../invoice-designer/preview/sampleScenarioText';
import { overlayQuoteSampleTenant } from '../../invoice-designer/preview/tenantBrandingOverlay';
import type { TenantParty } from '../../../lib/adapters/tenantPartyAdapter';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { LOCALE_CONFIG, normalizeLocale, type SupportedLocale } from '@alga-psa/core/i18n/config';
import { PreviewLocaleSelect } from '../../invoice-designer/preview/PreviewLocaleSelect';
import { PreviewSheetFrame } from '../../invoice-designer/preview/PreviewSheetFrame';
import type { PreviewZoomMode } from '../../invoice-designer/preview/previewSheetScale';

interface QuoteDocumentTemplateEditorProps {
  templateId: string | null;
  standardCode?: string | null;
  onBack?: () => void;
}

type EditorTab = 'visual' | 'code';
type VisualWorkspaceTab = 'design' | 'transforms' | 'preview';

const useDebouncedValue = <T,>(value: T, delayMs: number) => {
  const [debounced, setDebounced] = React.useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
};

const createInitialQuotePreviewSessionState = (): PreviewSessionState<QuoteViewModel> => ({
  ...createInitialPreviewSessionState<QuoteViewModel>(),
  selectedSampleId: DEFAULT_QUOTE_PREVIEW_SAMPLE_ID,
});

const buildPreviewSourceOptions = (
  t: (key: string, options?: Record<string, unknown>) => string,
): { value: PreviewSourceKind; label: string }[] => [
  { value: 'sample', label: t('templateEditor.preview.source.sample', { defaultValue: 'Sample' }) },
  { value: 'existing', label: t('templateEditor.preview.source.existing', { defaultValue: 'Existing' }) },
];

const QuoteDocumentTemplateEditor: React.FC<QuoteDocumentTemplateEditorProps> = ({ templateId, standardCode, onBack }) => {
  const { t, i18n } = useTranslation('msp/quotes');
  const { t: tInvoicing } = useTranslation('msp/invoicing');
  const { formatDate } = useFormatters();
  const focus = useDesignerFocusPreference('quote_layout');
  // In focus mode every level between the card and the designer shell passes the
  // remaining height down, so the shell fills the window.
  const fillHeight = focus.isFocused ? 'flex min-h-0 flex-1 flex-col' : '';
  const router = useRouter();
  const handleBack = () => onBack ? onBack() : router.push('/msp/billing?tab=quote-templates');
  const isNewTemplate = !templateId;
  const [template, setTemplate] = useState<Partial<IQuoteDocumentTemplate> | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorTab, setEditorTab] = useState<EditorTab>('visual');
  const [visualWorkspaceTab, setVisualWorkspaceTab] = useState<VisualWorkspaceTab>('design');
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const [editorHeight, setEditorHeight] = useState<string | number>('320px');
  const designerAreaRef = useRef<HTMLDivElement>(null);
  // In the normal layout the Design view takes the room left under the header instead of
  // guessing at the page chrome, so it ends where the page ends and nothing scrolls.
  const designerAreaHeight = useFitToAvailableHeight(designerAreaRef, {
    enabled: !focus.isFocused && editorTab === 'visual' && visualWorkspaceTab === 'design',
    minHeight: DESIGNER_AREA_MIN_HEIGHT,
  });
  const designerFill = focus.isFocused || designerAreaHeight !== null ? 'flex min-h-0 flex-1 flex-col' : '';

  // Designer store
  const designerLoadWorkspace = useInvoiceDesignerStore((state) => state.loadWorkspace);
  const designerResetWorkspace = useInvoiceDesignerStore((state) => state.resetWorkspace);
  const designerExportWorkspace = useInvoiceDesignerStore((state) => state.exportWorkspace);
  const designerNodes = useInvoiceDesignerStore((state) => state.nodes);
  const designerSnapToGrid = useInvoiceDesignerStore((state) => state.snapToGrid);
  const designerGridSize = useInvoiceDesignerStore((state) => state.gridSize);
  const designerShowGuides = useInvoiceDesignerStore((state) => state.showGuides);
  const designerShowRulers = useInvoiceDesignerStore((state) => state.showRulers);
  const designerCanvasScale = useInvoiceDesignerStore((state) => state.canvasScale);
  const designerTransforms = useInvoiceDesignerStore((state) => state.transforms);
  const designerRootId = useInvoiceDesignerStore((state) => state.rootId);
  const [designerHydratedFor, setDesignerHydratedFor] = useState<string | null>(null);

  // Preview state — the session carries the loaded quote when previewing an existing document.
  // The shared session seeds the invoice designer's default sample id, so a quote designer has to
  // seed its own scenario for the sample preview to render as soon as the tab opens.
  const [previewState, dispatch] = useReducer(
    previewSessionReducer<QuoteViewModel>,
    undefined,
    createInitialQuotePreviewSessionState,
  );
  const [authoritativePreview, setAuthoritativePreview] = useState<
    Awaited<ReturnType<typeof runAuthoritativeQuoteTemplatePreview>> | null
  >(null);
  const [manualRunNonce, setManualRunNonce] = useState(0);
  const [previewZoomMode, setPreviewZoomMode] = useState<PreviewZoomMode>('fit');
  const [previewScale, setPreviewScale] = useState<number | null>(null);
  // Preview the quote in the language a client would receive it in.
  const [previewLocale, setPreviewLocale] = useState<SupportedLocale>(
    () => normalizeLocale(i18n.language) ?? (LOCALE_CONFIG.defaultLocale as SupportedLocale),
  );
  const debouncedNodes = useDebouncedValue(designerNodes, 140);
  const previewRunSequence = useRef(0);
  const detailRequestSequence = useRef(0);

  const activeSampleId = previewState.selectedSampleId ?? DEFAULT_QUOTE_PREVIEW_SAMPLE_ID;
  const activeSample = useMemo(() => getQuotePreviewSampleScenarioById(activeSampleId), [activeSampleId]);
  // Sample scenarios ship a synthetic issuer; show the tenant's real branding so the preview matches
  // the document a client receives. Null branding keeps the synthetic party.
  const [tenantBranding, setTenantBranding] = useState<TenantParty | null>(null);
  useEffect(() => {
    let cancelled = false;
    getTenantBrandingForDocumentPreview()
      .then((party) => {
        if (!cancelled) setTenantBranding(party ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const previewData = useMemo(
    () => (previewState.sourceKind === 'sample'
      ? (activeSample ? overlayQuoteSampleTenant(activeSample.data, tenantBranding) : null)
      // Existing quotes already carry the tenant's real branding from the render adapter.
      : previewState.selectedInvoiceData),
    [activeSample, previewState.selectedInvoiceData, previewState.sourceKind, tenantBranding],
  );

  const generatedCodeViewSource = useMemo(() => {
    try {
      return exportWorkspaceToTemplateAstJson(designerExportWorkspace());
    } catch {
      return null;
    }
  }, [
    designerExportWorkspace,
    designerCanvasScale,
    designerGridSize,
    designerNodes,
    designerShowGuides,
    designerShowRulers,
    designerSnapToGrid,
    designerTransforms,
  ]);

  const previewWorkspace = useMemo(
    () => ({
      rootId: designerRootId,
      nodesById: Object.fromEntries(
        debouncedNodes.map((node) => [
          node.id,
          { id: node.id, type: node.type, props: node.props, children: node.children },
        ])
      ),
      transforms: designerTransforms,
      snapToGrid: designerSnapToGrid,
      gridSize: designerGridSize,
      showGuides: designerShowGuides,
      showRulers: designerShowRulers,
      canvasScale: designerCanvasScale,
    }),
    [designerCanvasScale, debouncedNodes, designerGridSize, designerRootId, designerShowGuides, designerShowRulers, designerSnapToGrid, designerTransforms]
  );

  const previewTemplate = useMemo(() => {
    if (!previewData) {
      return null;
    }
    try {
      const templateAst = exportWorkspaceToTemplateAst(previewWorkspace as any);
      return {
        template_id: `quote-designer-preview-${previewWorkspace.rootId ?? 'root'}-${manualRunNonce}`,
        name: 'Quote Designer Preview',
        version: 1,
        isStandard: false,
        templateAst,
      };
    } catch {
      return null;
    }
  }, [manualRunNonce, previewData, previewWorkspace]);

  const hasRenderedPreviewOutput = hasRenderablePreviewOutput({
    previewData,
    renderStatus: authoritativePreview?.render.status ?? 'idle',
    html: authoritativePreview?.render.html ?? null,
  });

  const hasValidSelectionForSource = hasValidPreviewSelectionForSource({
    sourceKind: previewState.sourceKind,
    selectedInvoiceId: previewState.selectedInvoiceId,
    selectedInvoiceData: previewState.selectedInvoiceData,
    previewData,
  });

  const statusLabels: Record<PreviewPipelinePhaseStatus, string> = {
    idle: t('templateEditor.pipeline.statuses.idle', { defaultValue: 'Waiting' }),
    running: t('templateEditor.pipeline.statuses.running', { defaultValue: 'Running' }),
    success: t('templateEditor.pipeline.statuses.success', { defaultValue: 'Success' }),
    error: t('templateEditor.pipeline.statuses.error', { defaultValue: 'Error' }),
  };
  const displayStatuses = derivePreviewPipelineDisplayStatuses({
    statuses: {
      shapeStatus: previewState.shapeStatus,
      renderStatus: previewState.renderStatus,
      verifyStatus: previewState.verifyStatus,
    },
    canDisplaySuccessStates: hasValidSelectionForSource && hasRenderedPreviewOutput,
  });

  const shapeDiagnostics = authoritativePreview?.compile.diagnostics ?? [];
  // The preview is the printed pages, drawn server-side; see previewPagination.server.
  const authoritativeDocumentHtml =
    authoritativePreview?.render.status === 'success' &&
    typeof authoritativePreview.render.documentHtml === 'string' &&
    authoritativePreview.render.documentHtml.length > 0
      ? authoritativePreview.render.documentHtml
      : null;
  const isPreviewRunning =
    previewState.shapeStatus === 'running' ||
    previewState.renderStatus === 'running' ||
    previewState.verifyStatus === 'running';

  const loadExistingQuoteOptions = async ({
    search,
    page,
    limit,
  }: {
    search: string;
    page: number;
    limit: number;
  }) => {
    const result = await listQuotes({
      page,
      pageSize: limit,
      search,
      sortBy: 'quote_date',
      sortOrder: 'desc',
    });
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      throw new Error(getErrorMessage(result));
    }
    return {
      options: result.data.map((quote) => ({
        value: quote.quote_id,
        label: quote.client_name
          ? `${quote.display_quote_number} · ${quote.client_name}`
          : quote.display_quote_number,
      })),
      total: result.total,
    };
  };

  // Load the selected existing quote's render model — the same view model the sent document uses.
  useEffect(() => {
    if (previewState.sourceKind !== 'existing' || !previewState.selectedInvoiceId) {
      return;
    }

    const requestId = ++detailRequestSequence.current;
    dispatch({ type: 'detail-load-start' });

    getQuoteForRendering(previewState.selectedInvoiceId)
      .then((quote) => {
        if (requestId !== detailRequestSequence.current) {
          return;
        }
        if (isActionMessageError(quote) || isActionPermissionError(quote)) {
          throw new Error(getErrorMessage(quote));
        }
        if (!quote) {
          throw new Error(t('templateEditor.errors.quoteNotFound', {
            defaultValue: 'Could not load quote details for preview.',
          }));
        }
        dispatch({ type: 'detail-load-success', payload: quote });
      })
      .catch((detailError) => {
        if (requestId !== detailRequestSequence.current) {
          return;
        }
        const message = detailError instanceof Error
          ? detailError.message
          : t('templateEditor.errors.quoteDetailLoad', { defaultValue: 'Failed to load quote details.' });
        dispatch({ type: 'detail-load-error', error: message });
      });
  }, [previewState.selectedInvoiceId, previewState.sourceKind, t]);

  // Load template
  useEffect(() => {
    const loadTemplate = async () => {
      try {
        setIsLoading(true);
        setError(null);

        if (templateId) {
          const loadedResult = await getQuoteDocumentTemplate(templateId);
          if (isActionPermissionError(loadedResult)) {
            throw new Error(getErrorMessage(loadedResult));
          }
          if (!loadedResult) {
            throw new Error(
              t('templateEditor.errors.notFound', {
                defaultValue: 'Quote document template not found.',
              }),
            );
          }
          setTemplate(loadedResult as IQuoteDocumentTemplate);
          return;
        }

        const initialAst = getStandardQuoteTemplateAstByCode(standardCode || 'standard-quote-default')
          ?? getStandardQuoteTemplateAstByCode('standard-quote-default')
          ?? { kind: 'invoice-template-ast', version: TEMPLATE_AST_VERSION, layout: { id: 'root', type: 'document', children: [] } };
        const standardName = standardCode
          ? standardCode.replace(/^standard-quote-/, '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
          : t('templateEditor.defaults.standardTemplate', { defaultValue: 'Standard Template' });
        setTemplate({
          name: standardCode
            ? t('templateEditor.defaults.copyOf', {
              defaultValue: 'Copy of {{name}}',
              name: standardName,
            })
            : '',
          version: 1,
          is_default: false,
          templateAst: initialAst,
        });
      } catch (loadError) {
        console.error('Error loading quote template editor:', loadError);
        setError(
          loadError instanceof Error
            ? loadError.message
            : t('templateEditor.errors.load', {
              defaultValue: 'Failed to load quote template editor',
            }),
        );
      } finally {
        setIsLoading(false);
      }
    };

    void loadTemplate();
  }, [standardCode, t, templateId]);

  // Hydrate designer workspace from template AST
  useEffect(() => {
    if (!template) {
      return;
    }

    const hydrationKey = templateId ?? 'new';
    if (designerHydratedFor === hydrationKey) {
      return;
    }

    const templateAst = (template as Record<string, unknown>)?.templateAst;
    if (templateAst && typeof templateAst === 'object') {
      try {
        const importedWorkspace = importTemplateAstToWorkspace(templateAst as any);
        designerLoadWorkspace(importedWorkspace);
        setDesignerHydratedFor(hydrationKey);
        return;
      } catch {
        // fall through to reset
      }
    }

    designerResetWorkspace();
    setDesignerHydratedFor(hydrationKey);
  }, [designerHydratedFor, designerLoadWorkspace, designerResetWorkspace, template, templateId]);

  // Editor height calculation
  useEffect(() => {
    const calculateHeight = () => {
      if (editorContainerRef.current) {
        const rect = editorContainerRef.current.getBoundingClientRect();
        const calculatedHeight = window.innerHeight - rect.top - 100;
        setEditorHeight(Math.max(calculatedHeight, 200));
      }
    };
    calculateHeight();
    window.addEventListener('resize', calculateHeight);
    return () => window.removeEventListener('resize', calculateHeight);
  }, [isLoading, focus.isFocused]);

  // Preview pipeline
  useEffect(() => {
    if (visualWorkspaceTab !== 'preview' || editorTab !== 'visual') {
      return;
    }

    if (!previewData) {
      previewRunSequence.current += 1;
      dispatch({ type: 'pipeline-reset' });
      const shouldRetainPreviousRender =
        previewState.sourceKind === 'existing' &&
        (previewState.isInvoiceDetailLoading || Boolean(previewState.selectedInvoiceId));
      if (!shouldRetainPreviousRender) {
        setAuthoritativePreview(null);
      }
      return;
    }

    const requestId = ++previewRunSequence.current;
    dispatch({ type: 'pipeline-reset' });
    dispatch({ type: 'pipeline-phase-start', phase: 'shape' });
    dispatch({ type: 'pipeline-phase-start', phase: 'render' });
    dispatch({ type: 'pipeline-phase-start', phase: 'verify' });

    runAuthoritativeQuoteTemplatePreview({
      workspace: previewWorkspace as any,
      quoteData: previewData,
      locale: previewLocale,
    })
      .then((result) => {
        if (requestId !== previewRunSequence.current) return;
        setAuthoritativePreview(result);
        dispatch({ type: result.compile.status === 'error' ? 'pipeline-phase-error' : 'pipeline-phase-success', phase: 'shape', ...(result.compile.status === 'error' ? { error: result.compile.error ?? t('templateEditor.pipeline.shapeFailed', { defaultValue: 'Shape failed.' }) } : {}) } as any);
        dispatch({ type: result.render.status === 'error' ? 'pipeline-phase-error' : 'pipeline-phase-success', phase: 'render', ...(result.render.status === 'error' ? { error: result.render.error ?? t('templateEditor.pipeline.renderFailed', { defaultValue: 'Render failed.' }) } : {}) } as any);
        dispatch({ type: 'pipeline-phase-success', phase: 'verify' });
      })
      .catch((catchError) => {
        if (requestId !== previewRunSequence.current) return;
        const message = catchError instanceof Error ? catchError.message : t('templateEditor.errors.previewPipeline', { defaultValue: 'Preview pipeline failed.' });
        setAuthoritativePreview(null);
        dispatch({ type: 'pipeline-phase-error', phase: 'shape', error: message });
      });
  }, [
    editorTab,
    manualRunNonce,
    previewData,
    previewLocale,
    previewState.isInvoiceDetailLoading,
    previewState.selectedInvoiceId,
    previewState.sourceKind,
    previewWorkspace,
    t,
    visualWorkspaceTab,
  ]);

  const handleSave = async () => {
    if (!template) return;

    if (!template.name || template.name.trim() === '') {
      setError(
        t('templateEditor.errors.nameRequired', {
          defaultValue: 'Template name is required.',
        }),
      );
      return;
    }

    try {
      setIsSaving(true);
      setError(null);

      const workspace = designerExportWorkspace();
      let ast;
      try {
        ast = exportWorkspaceToTemplateAst(workspace);
      } catch (compilerError) {
        const message = compilerError instanceof Error ? compilerError.message : t('templateEditor.errors.unknownAstExport', { defaultValue: 'Unknown AST export error' });
        setError(
          t('templateEditor.errors.exportAst', {
            defaultValue: 'Failed to export template AST from visual workspace: {{message}}',
            message,
          }),
        );
        return;
      }

      const result = await saveQuoteDocumentTemplate({
        ...template,
        template_id: template.template_id,
        templateAst: ast as any,
      });

      if (isActionPermissionError(result)) {
        throw new Error(getErrorMessage(result));
      }

      const saveResult = result as { success: boolean; template?: IQuoteDocumentTemplate; error?: string };
      if (!saveResult.success || !saveResult.template) {
        throw new Error(
          saveResult.error
            || t('templateEditor.errors.saveFailed', {
              defaultValue: 'Failed to save quote template',
            }),
        );
      }

      setTemplate(saveResult.template);
      router.push(`/msp/billing?tab=quote-templates&templateId=${saveResult.template.template_id}`);
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : t('templateEditor.errors.saveFailed', {
            defaultValue: 'Failed to save quote template',
          }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  // One compact header row (back, title, name, version, saved status, actions) leaves the rest
  // of the window to the designer, exactly as the invoice layout editor does, so the page never
  // scrolls while editing and nothing the job needs sits below the fold.
  return (
    <DesignerFocusSurface
      id="quote-template-editor-surface"
      focused={focus.isFocused}
      onFocusedChange={focus.setFocused}
    >
    <Card
      className={fillHeight ? `${fillHeight} rounded-none border-0` : undefined}
      style={focus.isFocused ? { boxShadow: 'none' } : undefined}
    >
      <CardHeader className="pb-3 shrink-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <BackNav id="quote-template-editor-back" onBack={() => handleBack()} backTo="quoteLayouts" />
          <h2 className="min-w-0 max-w-[20rem] truncate text-lg font-semibold">
            {isNewTemplate
              ? t('templateEditor.headings.newLayout', { defaultValue: 'New quote layout' })
              : t('templateEditor.titles.edit', {
                defaultValue: 'Edit layout: {{name}}',
                name: template?.name || templateId,
              })}
          </h2>
          <div className="flex min-w-[260px] flex-1 items-center gap-2">
            <label
              htmlFor="quote-template-name-input"
              className="whitespace-nowrap text-sm font-medium text-[rgb(var(--color-text-700))]"
            >
              {t('templateEditor.fields.templateName', { defaultValue: 'Template name' })}
            </label>
            <Input
              id="quote-template-name-input"
              value={template?.name || ''}
              onChange={(event) => setTemplate((current) => ({ ...(current ?? {}), name: event.target.value }))}
              placeholder={t('templateEditor.placeholders.templateName', { defaultValue: 'Quote template' })}
              disabled={isLoading}
              containerClassName="flex-1"
            />
          </div>
          <div className="flex items-center gap-2">
            <label
              htmlFor="quote-template-version-input"
              className="whitespace-nowrap text-sm font-medium text-[rgb(var(--color-text-700))]"
            >
              {t('templateEditor.fields.version', { defaultValue: 'Version' })}
            </label>
            <NumericInput
              id="quote-template-version-input"
              disabled={isLoading}
              containerClassName="w-20"
              maxDecimals={0}
              min={1}
              value={template?.version || 1}
              onChange={(version) => setTemplate((current) => ({ ...(current ?? {}), version: version || 1 }))}
            />
          </div>
          <div className="flex items-center gap-2">
            <span
              id="quote-template-save-status"
              className="text-xs text-muted-foreground"
              aria-live="polite"
              title={template?.created_at
                ? t('templateEditor.fields.created', {
                  defaultValue: 'Created {{time}}',
                  time: formatDate(template.created_at, { dateStyle: 'medium', timeStyle: 'short' }),
                })
                : undefined}
            >
              {template?.updated_at
                ? t('templateEditor.fields.savedAt', {
                  defaultValue: 'Saved {{time}}',
                  time: formatDate(template.updated_at, { dateStyle: 'medium', timeStyle: 'short' }),
                })
                : t('templateEditor.fields.notSaved', { defaultValue: 'Not saved yet' })}
            </span>
            <DesignerFocusToggle id="quote-template-editor-focus-toggle" />
            <Button
              id="quote-template-editor-close"
              variant="outline"
              onClick={() => handleBack()}
              disabled={isLoading}
            >
              {t('common.actions.close', { defaultValue: 'Close' })}
            </Button>
            <Button id="quote-template-editor-save" onClick={() => void handleSave()} disabled={isSaving || isLoading}>
              {isSaving
                ? t('common:actions.saving')
                : t('templateEditor.actions.saveLayout', { defaultValue: 'Save layout' })}
            </Button>
          </div>
        </div>
        {error ? (
          <Alert variant="destructive" className="mt-2" id="quote-template-editor-error-alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </CardHeader>
      <CardContent className={`pt-0 ${fillHeight}`.trim()}>
      <Tabs
        value={editorTab}
        onValueChange={(value) => setEditorTab(value as EditorTab)}
        className={`space-y-4 ${fillHeight}`.trim()}
      >
        <TabsList>
          <TabsTrigger value="visual" data-automation-id="quote-template-editor-visual-tab">{t('templateEditor.tabs.visual', { defaultValue: 'Visual' })}</TabsTrigger>
          <TabsTrigger value="code" data-automation-id="quote-template-editor-code-tab">{t('templateEditor.tabs.code', { defaultValue: 'Code' })}</TabsTrigger>
        </TabsList>

        <TabsContent value="visual" className={`pt-4 space-y-3 ${fillHeight}`.trim()}>
          <div
            ref={designerAreaRef}
            className={`border rounded overflow-hidden bg-card ${designerFill}`.trim()}
            style={designerAreaHeight === null ? undefined : { height: designerAreaHeight }}
            id="quote-template-visual-designer"
          >
            <Tabs
              value={visualWorkspaceTab}
              onValueChange={(value) => setVisualWorkspaceTab(value as VisualWorkspaceTab)}
              data-automation-id="quote-designer-visual-workspace-tabs"
              className={designerFill || undefined}
            >
              <TabsList>
                <TabsTrigger value="design" data-automation-id="quote-designer-design-tab">{t('templateEditor.tabs.design', { defaultValue: 'Design' })}</TabsTrigger>
                <TabsTrigger value="transforms" data-automation-id="quote-designer-transforms-tab">{t('templateEditor.tabs.transforms', { defaultValue: 'Transforms' })}</TabsTrigger>
                <TabsTrigger value="preview" data-automation-id="quote-designer-preview-tab">{t('templateEditor.tabs.preview', { defaultValue: 'Preview' })}</TabsTrigger>
              </TabsList>

              <TabsContent value="design" className={`pt-3 ${designerFill}`.trim()}>
                <DesignerShell fillParent={designerAreaHeight !== null} />
              </TabsContent>

              <TabsContent
                value="transforms"
                className={`pt-3 ${focus.isFocused ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : ''}`.trim()}
              >
                <TransformsWorkspace
                  previewState={previewState}
                  previewData={previewData}
                  activeSample={activeSample}
                  onSourceKindChange={(source) => dispatch({ type: 'set-source', source })}
                  onSampleChange={(sampleId) => dispatch({ type: 'set-sample', sampleId })}
                  onExistingInvoiceChange={(quoteId) => dispatch({ type: 'select-existing-invoice', invoiceId: quoteId })}
                  onClearExistingInvoice={() => dispatch({ type: 'clear-existing-invoice' })}
                  loadExistingInvoiceOptions={loadExistingQuoteOptions}
                />
              </TabsContent>

              <TabsContent
                value="preview"
                className={`pt-3 space-y-3 ${focus.isFocused ? 'min-h-0 flex-1 overflow-y-auto' : ''}`.trim()}
              >
                <div className="rounded-md border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-card))] px-4 py-3 space-y-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <ViewSwitcher
                      currentView={previewState.sourceKind}
                      onChange={(source: PreviewSourceKind) => dispatch({ type: 'set-source', source })}
                      options={buildPreviewSourceOptions(t)}
                    />
                  </div>

                  {previewState.sourceKind === 'sample' ? (
                    <div className="space-y-1">
                      <label htmlFor="quote-preview-sample-select" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                        {t('templateEditor.preview.sampleScenario', { defaultValue: 'Sample scenario' })}
                      </label>
                      <div className="w-fit">
                        <CustomSelect
                          id="quote-designer-preview-sample-select"
                          options={QUOTE_PREVIEW_SAMPLE_SCENARIOS.map((scenario) => ({
                            value: scenario.id,
                            label: translateSampleScenario(tInvoicing, scenario).label,
                          }))}
                          value={activeSample?.id ?? ''}
                          onValueChange={(value: string) => dispatch({ type: 'set-sample', sampleId: value })}
                          placeholder={t('templateEditor.preview.selectScenario', { defaultValue: 'Select scenario...' })}
                        />
                      </div>
                      {activeSample && (
                        <p className="text-xs text-slate-500" data-automation-id="quote-designer-preview-sample-description">
                          {translateSampleScenario(tInvoicing, activeSample).description}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="w-72">
                      <AsyncSearchableSelect
                        id="quote-designer-preview-existing-select"
                        value={previewState.selectedInvoiceId ?? ''}
                        onChange={(value: string) => {
                          if (!value) {
                            dispatch({ type: 'clear-existing-invoice' });
                            return;
                          }
                          dispatch({ type: 'select-existing-invoice', invoiceId: value });
                        }}
                        loadOptions={loadExistingQuoteOptions}
                        placeholder={t('templateEditor.preview.searchQuotes', { defaultValue: 'Search quotes...' })}
                        searchPlaceholder={t('templateEditor.preview.searchQuotesHint', { defaultValue: 'Search by number or client...' })}
                        emptyMessage={t('templateEditor.preview.noQuotesFound', { defaultValue: 'No quotes found.' })}
                        dropdownMode="overlay"
                        label={t('templateEditor.preview.selectQuote', { defaultValue: 'Select quote' })}
                      />
                    </div>
                  )}

                  {previewState.sourceKind === 'existing' && previewState.isInvoiceDetailLoading && (
                    <p
                      className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-2 py-1 text-xs text-slate-500 dark:text-slate-400"
                      data-automation-id="quote-designer-preview-existing-detail-loading"
                    >
                      {t('templateEditor.preview.loadingQuoteDetails', { defaultValue: 'Loading quote details...' })}
                    </p>
                  )}

                  {previewState.sourceKind === 'existing' && previewState.invoiceDetailError && (
                    <p
                      className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive"
                      data-automation-id="quote-designer-preview-existing-detail-error"
                    >
                      {previewState.invoiceDetailError}
                    </p>
                  )}

                  {previewState.sourceKind === 'existing' && !previewState.selectedInvoiceId && (
                    <p
                      className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-2 py-1 text-xs text-slate-500 dark:text-slate-400"
                      data-automation-id="quote-designer-preview-existing-detail-empty"
                    >
                      {t('templateEditor.preview.selectQuoteHint', { defaultValue: 'Select a quote to preview data-bound output.' })}
                    </p>
                  )}
                </div>

                <div
                  className="rounded-md border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-3 py-2 space-y-2"
                  data-automation-id="quote-designer-preview-pipeline-status"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                      <span className="font-semibold">{t('templateEditor.pipeline.shape', { defaultValue: 'Shape' })}</span>
                      <span className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-2 py-0.5 uppercase">
                        {statusLabels[displayStatuses.shapeStatus]}
                      </span>
                      <span className="font-semibold">{t('templateEditor.pipeline.render', { defaultValue: 'Render' })}</span>
                      <span className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] px-2 py-0.5 uppercase">
                        {statusLabels[displayStatuses.renderStatus]}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <ViewSwitcher
                        aria-label={t('templateEditor.preview.zoom.label', { defaultValue: 'Preview zoom' })}
                        currentView={previewZoomMode}
                        onChange={(mode: PreviewZoomMode) => setPreviewZoomMode(mode)}
                        options={[
                          {
                            value: 'fit',
                            id: 'quote-designer-preview-zoom-fit',
                            label: previewZoomMode === 'fit' && previewScale !== null
                              ? t('templateEditor.preview.zoom.fitWithScale', {
                                defaultValue: 'Fit ({{percent}}%)',
                                percent: Math.round(previewScale * 100),
                              })
                              : t('templateEditor.preview.zoom.fit', { defaultValue: 'Fit' }),
                          },
                          {
                            value: 'actual',
                            id: 'quote-designer-preview-zoom-actual',
                            label: t('templateEditor.preview.zoom.actual', { defaultValue: '100%' }),
                          },
                        ]}
                      />
                      <PreviewLocaleSelect
                        id="quote-designer-preview-locale-select"
                        value={previewLocale}
                        onChange={setPreviewLocale}
                        disabled={!previewData || isPreviewRunning}
                      />
                      <Button
                        id="quote-designer-preview-rerun-button"
                        variant="outline"
                        size="sm"
                        disabled={!previewData || isPreviewRunning}
                        onClick={() => setManualRunNonce((value) => value + 1)}
                      >
                        {t('templateEditor.actions.rerun', { defaultValue: 'Re-run' })}
                      </Button>
                    </div>
                  </div>

                  {authoritativePreview?.compile.status === 'error' && (
                    <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive space-y-1">
                      <p>{authoritativePreview.compile.error ?? t('templateEditor.pipeline.shapingFailed', { defaultValue: 'Shaping failed.' })}</p>
                      {authoritativePreview.compile.details && (
                        <p className="text-[11px] text-destructive">{authoritativePreview.compile.details}</p>
                      )}
                    </div>
                  )}

                  {shapeDiagnostics.length > 0 && (
                    <ul className="space-y-1 text-xs">
                      {shapeDiagnostics.map((diagnostic, index) => (
                        <li
                          key={`${diagnostic.raw}-${index}`}
                          className="rounded border border-warning/30 bg-warning/10 px-2 py-1 text-warning"
                        >
                          <span className="font-semibold uppercase">{t(`templateEditor.pipeline.severities.${diagnostic.severity}`, { defaultValue: diagnostic.severity })}</span>{' '}
                          <span>{diagnostic.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="border dark:border-[rgb(var(--color-border-200))] rounded overflow-hidden bg-white dark:bg-[rgb(var(--color-card))] min-h-[320px]">
                  {!previewData && (
                    <div className="p-4 text-sm text-slate-500">
                      {previewState.sourceKind === 'existing'
                        ? t('templateEditor.preview.selectQuoteHint', {
                          defaultValue: 'Select a quote to preview data-bound output.',
                        })
                        : t('templateEditor.preview.selectScenarioPrompt', {
                          defaultValue: 'Select a sample scenario to generate an authoritative preview.',
                        })}
                    </div>
                  )}

                  {previewData && isPreviewRunning && (
                    <div className="p-4 text-sm text-slate-500">
                      {t('templateEditor.preview.rendering', { defaultValue: 'Shaping and rendering preview...' })}
                    </div>
                  )}

                  {previewData && !previewTemplate && (
                    <Alert variant="destructive" className="rounded-none border-x-0 border-b-0">
                      <AlertDescription className="text-sm">
                        {t('templateEditor.preview.templateGenerationFailed', {
                          defaultValue: 'Preview template could not be generated from the current workspace.',
                        })}
                      </AlertDescription>
                    </Alert>
                  )}

                  {previewData && previewTemplate && authoritativePreview?.render.status === 'error' && (
                    <Alert variant="destructive" className="rounded-none border-x-0 border-b-0">
                      <AlertDescription className="text-sm">
                        {authoritativePreview.render.error ?? t('templateEditor.preview.renderFailed', { defaultValue: 'Preview rendering failed.' })}
                      </AlertDescription>
                    </Alert>
                  )}

                  {previewData && previewTemplate && authoritativeDocumentHtml && (
                    <div className="p-2">
                      <PreviewSheetFrame
                        title={t('templateEditor.preview.frameTitle', { defaultValue: 'Quote preview' })}
                        html={authoritativeDocumentHtml}
                        zoomMode={previewZoomMode}
                        onScaleChange={setPreviewScale}
                        automationId="quote-designer-preview-frame"
                      />
                    </div>
                  )}
                </div>
              </TabsContent>
            </Tabs>
          </div>
        </TabsContent>

        <TabsContent
          value="code"
          className={`pt-4 ${focus.isFocused ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : ''}`.trim()}
        >
          <Alert variant="info" className="mb-3">
            <AlertDescription>
              {t('templateEditor.codeReadonly', {
                defaultValue: 'Code view is generated from the Visual workspace and is read-only.',
              })}
            </AlertDescription>
          </Alert>
          <div ref={editorContainerRef} className="mt-1 border rounded-md overflow-hidden">
            <Editor
              height={editorHeight}
              defaultLanguage="json"
              value={generatedCodeViewSource ?? ''}
              onChange={() => {}}
              options={{
                minimap: { enabled: true },
                scrollBeyondLastLine: false,
                automaticLayout: true,
                fontSize: 14,
                readOnly: true,
              }}
              theme="vs-dark"
            />
          </div>
        </TabsContent>
      </Tabs>
      </CardContent>
    </Card>
    </DesignerFocusSurface>
  );
};

export default QuoteDocumentTemplateEditor;
