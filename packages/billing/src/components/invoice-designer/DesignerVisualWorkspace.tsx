'use client';

import { CanvasDocumentPreviewContext } from './canvas/DesignCanvas';

import React, { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { fetchInvoicesPaginated, getInvoiceForRendering } from '@alga-psa/billing/actions/invoiceQueries';
import { runAuthoritativeInvoiceTemplatePreview } from '@alga-psa/billing/actions/invoiceTemplatePreview';
import { getTenantBrandingForDocumentPreview } from '@alga-psa/billing/actions/tenantBrandingPreview';
import { mapDbInvoiceToWasmViewModel } from '@alga-psa/billing/lib/adapters/invoiceAdapters';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IInvoiceTemplate } from '@alga-psa/types';
import { exportWorkspaceToTemplateAst } from './ast/workspaceAst';
import { DesignerShell } from './DesignerShell';
import TransformsWorkspace from './transforms/TransformsWorkspace';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { normalizeLocale, type SupportedLocale } from '@alga-psa/core/i18n/config';
import { PreviewLocaleSelect } from './preview/PreviewLocaleSelect';
import { PreviewSheetFrame } from './preview/PreviewSheetFrame';
import type { PreviewZoomMode } from './preview/previewSheetScale';
import { useInvoiceDesignerStore } from './state/designerStore';
import {
  createInitialPreviewSessionState,
  previewSessionReducer,
  type PreviewSourceKind,
} from './preview/previewSessionState';
import {
  derivePreviewPipelineDisplayStatuses,
  hasRenderablePreviewOutput,
  hasValidPreviewSelectionForSource,
} from './preview/previewStatus';
import type { PreviewPipelinePhaseStatus } from './preview/previewSessionState';
import {
  DEFAULT_PREVIEW_SAMPLE_ID,
  getPreviewSampleScenarioById,
  INVOICE_PREVIEW_SAMPLE_SCENARIOS,
} from './preview/sampleScenarios';
import { translateSampleScenario } from './preview/sampleScenarioText';
import { overlayInvoiceSampleTenant } from './preview/tenantBrandingOverlay';
import type { TenantParty } from '../../lib/adapters/tenantPartyAdapter';

type VisualWorkspaceTab = 'design' | 'transforms' | 'preview';

type DesignerVisualWorkspaceProps = {
  visualWorkspaceTab: VisualWorkspaceTab;
  onVisualWorkspaceTabChange: (tab: VisualWorkspaceTab) => void;
  previewPaused?: boolean;
  /** Focus mode: pass the height the host has taken down to the designer shell. */
  fillHeight?: boolean;
};

const useDebouncedValue = <T,>(value: T, delayMs: number) => {
  const [debounced, setDebounced] = React.useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
};

const buildPreviewSourceOptions = (t: (key: string, options?: Record<string, unknown>) => string): { value: PreviewSourceKind; label: string }[] => [
  { value: 'sample', label: t('designer.workspace.preview.source.sample', { defaultValue: 'Sample' }) },
  { value: 'existing', label: t('designer.workspace.preview.source.existing', { defaultValue: 'Existing' }) },
];

export const DesignerVisualWorkspace: React.FC<DesignerVisualWorkspaceProps> = ({
  visualWorkspaceTab,
  onVisualWorkspaceTabChange,
  previewPaused = false,
  fillHeight = false,
}) => {
  const { t, i18n } = useTranslation('msp/invoicing');
  const nodes = useInvoiceDesignerStore((state) => state.nodes);
  const canvasScale = useInvoiceDesignerStore((state) => state.canvasScale);
  const showGuides = useInvoiceDesignerStore((state) => state.showGuides);
  const showRulers = useInvoiceDesignerStore((state) => state.showRulers);
  const gridSize = useInvoiceDesignerStore((state) => state.gridSize);
  const snapToGrid = useInvoiceDesignerStore((state) => state.snapToGrid);
  const rootId = useInvoiceDesignerStore((state) => state.rootId);
  const transforms = useInvoiceDesignerStore((state) => state.transforms);

  const [previewState, dispatch] = useReducer(previewSessionReducer, normalizeLocale(i18n.language) ?? undefined, createInitialPreviewSessionState);
  const [authoritativePreview, setAuthoritativePreview] = useState<
    Awaited<ReturnType<typeof runAuthoritativeInvoiceTemplatePreview>> | null
  >(null);
  const [manualRunNonce, setManualRunNonce] = useState(0);
  const debouncedNodes = useDebouncedValue(nodes, 140);
  const detailRequestSequence = useRef(0);
  const previewRunSequence = useRef(0);

  const activeSampleId = previewState.selectedSampleId ?? DEFAULT_PREVIEW_SAMPLE_ID;
  const activeSample = useMemo(() => getPreviewSampleScenarioById(activeSampleId), [activeSampleId]);
  // Sample scenarios ship a synthetic issuer; show the tenant's real branding so the preview matches
  // the document a client receives. Existing invoices take the same Settings > Branding logo
  // from the tenant party the invoice view model already carries; that path does not use this state.
  const [tenantBranding, setTenantBranding] = useState<TenantParty | null>(null);
  const [previewZoomMode, setPreviewZoomMode] = useState<PreviewZoomMode>('fit');
  const [previewScale, setPreviewScale] = useState<number | null>(null);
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
      ? (activeSample ? overlayInvoiceSampleTenant(activeSample.data, tenantBranding) : null)
      : previewState.selectedInvoiceData),
    [activeSample, previewState.selectedInvoiceData, previewState.sourceKind, tenantBranding],
  );
  const hasValidSelectionForSource = hasValidPreviewSelectionForSource({
    sourceKind: previewState.sourceKind,
    selectedInvoiceId: previewState.selectedInvoiceId,
    selectedInvoiceData: previewState.selectedInvoiceData,
    previewData,
  });
  const hasRenderedPreviewOutput = hasRenderablePreviewOutput({
    previewData,
    renderStatus: authoritativePreview?.render.status ?? 'idle',
    html: authoritativePreview?.render.html ?? null,
  });
  const canDisplaySuccessStates = hasValidSelectionForSource && hasRenderedPreviewOutput;
  const previewWorkspace = useMemo(
    () => ({
      rootId,
      nodesById: Object.fromEntries(
        debouncedNodes.map((node) => [
          node.id,
          { id: node.id, type: node.type, props: node.props, children: node.children },
        ])
      ),
      transforms,
      snapToGrid,
      gridSize,
      showGuides,
      showRulers,
      canvasScale,
    }),
    [canvasScale, debouncedNodes, gridSize, rootId, showGuides, showRulers, snapToGrid, transforms]
  );
  const previewTemplate = useMemo<IInvoiceTemplate | null>(() => {
    if (!previewData) {
      return null;
    }
    try {
      const templateAst = exportWorkspaceToTemplateAst(previewWorkspace as any);
      return {
        template_id: `designer-preview-${previewWorkspace.rootId ?? 'root'}-${manualRunNonce}`,
        name: 'Designer Preview',
        version: 1,
        isStandard: false,
        templateAst,
      } as IInvoiceTemplate;
    } catch {
      return null;
    }
  }, [manualRunNonce, previewData, previewWorkspace]);
  const statusLabels: Record<PreviewPipelinePhaseStatus, string> = {
    idle: t('designer.workspace.preview.statuses.idle', { defaultValue: 'Waiting' }),
    running: t('designer.workspace.preview.statuses.running', { defaultValue: 'Running' }),
    success: t('designer.workspace.preview.statuses.success', { defaultValue: 'Success' }),
    error: t('designer.workspace.preview.statuses.error', { defaultValue: 'Error' }),
  };
  const displayStatuses = derivePreviewPipelineDisplayStatuses({
    statuses: {
      shapeStatus: previewState.shapeStatus,
      renderStatus: previewState.renderStatus,
      verifyStatus: previewState.verifyStatus,
    },
    canDisplaySuccessStates,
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
  const loadExistingInvoiceOptions = async ({
    search,
    page,
    limit,
  }: {
    search: string;
    page: number;
    limit: number;
  }) => {
    const result = await fetchInvoicesPaginated({
      page,
      pageSize: limit,
      searchTerm: search,
      status: 'all',
      sortBy: 'invoice_date',
      sortOrder: 'desc',
    });
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      throw new Error(getErrorMessage(result));
    }
    return {
      options: result.invoices.map((inv) => ({
        value: inv.invoice_id,
        label: `${inv.invoice_number} · ${inv.client.name}`,
      })),
      total: result.total,
    };
  };

  useEffect(() => {
    if (previewState.sourceKind !== 'existing' || !previewState.selectedInvoiceId) {
      return;
    }

    const requestId = ++detailRequestSequence.current;
    dispatch({ type: 'detail-load-start' });

    getInvoiceForRendering(previewState.selectedInvoiceId)
      .then((invoice) => {
        if (requestId !== detailRequestSequence.current) {
          return;
        }
        if (isActionMessageError(invoice) || isActionPermissionError(invoice)) {
          throw new Error(getErrorMessage(invoice));
        }
        const mapped = mapDbInvoiceToWasmViewModel(invoice);
        if (!mapped) {
          throw new Error(t('designer.workspace.preview.errors.mapInvoice', {
            defaultValue: 'Could not map invoice details for preview.',
          }));
        }
        dispatch({ type: 'detail-load-success', payload: mapped });
      })
      .catch((error) => {
        if (requestId !== detailRequestSequence.current) {
          return;
        }
        const message = error instanceof Error ? error.message : t('designer.workspace.preview.errors.loadInvoice', {
          defaultValue: 'Failed to load invoice details.',
        });
        dispatch({ type: 'detail-load-error', error: message });
      });
  }, [previewState.selectedInvoiceId, previewState.sourceKind]);

  useEffect(() => {
    if (previewPaused) {
      previewRunSequence.current += 1;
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

    runAuthoritativeInvoiceTemplatePreview({
      workspace: previewWorkspace as any,
      invoiceData: previewData,
      locale: previewState.selectedLocale,
    })
      .then((result) => {
        if (requestId !== previewRunSequence.current) {
          return;
        }

        setAuthoritativePreview(result);

        if (result.compile.status === 'error') {
          dispatch({ type: 'pipeline-phase-error', phase: 'shape', error: result.compile.error ?? t('designer.workspace.preview.errors.shape', {
            defaultValue: 'Shape failed.',
          }) });
        } else if (result.compile.status === 'success') {
          dispatch({ type: 'pipeline-phase-success', phase: 'shape' });
        }

        if (result.render.status === 'error') {
          dispatch({ type: 'pipeline-phase-error', phase: 'render', error: result.render.error ?? t('designer.workspace.preview.errors.render', {
            defaultValue: 'Render failed.',
          }) });
        } else if (result.render.status === 'success') {
          dispatch({ type: 'pipeline-phase-success', phase: 'render' });
        }

        if (result.verification.status === 'error') {
          dispatch({
            type: 'pipeline-phase-error',
            phase: 'verify',
            error: result.verification.error ?? t('designer.workspace.preview.errors.verification', {
              defaultValue: 'Verification failed.',
            }),
          });
        } else if (result.verification.status === 'pass' || result.verification.status === 'issues') {
          dispatch({ type: 'pipeline-phase-success', phase: 'verify' });
        }
      })
      .catch((error) => {
        if (requestId !== previewRunSequence.current) {
          return;
        }
        const message = error instanceof Error ? error.message : t('designer.workspace.preview.errors.pipeline', {
          defaultValue: 'Preview pipeline failed.',
        });
        setAuthoritativePreview(null);
        dispatch({ type: 'pipeline-phase-error', phase: 'shape', error: message });
      });
  }, [
    previewPaused,
    manualRunNonce,
    previewData,
    previewWorkspace,
    previewState.isInvoiceDetailLoading,
    previewState.selectedInvoiceId,
    previewState.selectedLocale,
    previewState.sourceKind,
    visualWorkspaceTab,
  ]);

  const fill = fillHeight ? 'flex min-h-0 flex-1 flex-col' : '';

  return (
    <Tabs
      value={visualWorkspaceTab}
      onValueChange={(value) => onVisualWorkspaceTabChange(value as VisualWorkspaceTab)}
      data-automation-id="invoice-designer-visual-workspace-tabs"
      className={fill || undefined}
    >
      <TabsList>
        <TabsTrigger value="design" data-automation-id="invoice-designer-design-tab">
          {t('designer.workspace.tabs.design', { defaultValue: 'Design' })}
        </TabsTrigger>
        <TabsTrigger value="transforms" data-automation-id="invoice-designer-transforms-tab">
          {t('designer.workspace.tabs.transforms', { defaultValue: 'Transforms' })}
        </TabsTrigger>
        <TabsTrigger value="preview" data-automation-id="invoice-designer-preview-tab">
          {t('designer.workspace.tabs.preview', { defaultValue: 'Preview' })}
        </TabsTrigger>
      </TabsList>

      <TabsContent value="design" className={`pt-block ${fill}`.trim()}>
        <CanvasDocumentPreviewContext.Provider value={{ data: previewData, presentationLabels: authoritativePreview?.presentationLabels, locale: authoritativePreview?.effectiveLocale ?? previewState.selectedLocale }}>
          <DesignerShell fillParent={fillHeight} />
        </CanvasDocumentPreviewContext.Provider>
      </TabsContent>

      <TabsContent
        value="transforms"
        className={`pt-block ${fillHeight ? 'flex min-h-0 flex-1 flex-col overflow-y-auto' : ''}`.trim()}
      >
        <TransformsWorkspace
          previewState={previewState}
          previewData={previewData}
          activeSample={activeSample}
          onSourceKindChange={(source) => dispatch({ type: 'set-source', source })}
          onSampleChange={(sampleId) => dispatch({ type: 'set-sample', sampleId })}
          onExistingInvoiceChange={(invoiceId) => dispatch({ type: 'select-existing-invoice', invoiceId })}
          onClearExistingInvoice={() => dispatch({ type: 'clear-existing-invoice' })}
          loadExistingInvoiceOptions={loadExistingInvoiceOptions}
        />
      </TabsContent>

      <TabsContent
        value="preview"
        className={`pt-block space-y-field ${fillHeight ? 'min-h-0 flex-1 overflow-y-auto' : ''}`.trim()}
      >
        <div className="rounded-md border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-card))] px-tile-x py-tile-y space-y-field">
          <div className="flex flex-wrap items-center gap-toolbar">
            <ViewSwitcher
              currentView={previewState.sourceKind}
              onChange={(source: PreviewSourceKind) => dispatch({ type: 'set-source', source })}
              options={buildPreviewSourceOptions(t)}
            />
          </div>

          {previewState.sourceKind === 'sample' ? (
            <div className="space-y-label">
              <label htmlFor="preview-sample-select" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                {t('designer.workspace.preview.sampleScenario', { defaultValue: 'Sample scenario' })}
              </label>
              <div className="w-fit">
                <CustomSelect
                  showPlaceholderInDropdown={false}
                  id="invoice-designer-preview-sample-select"
                  options={INVOICE_PREVIEW_SAMPLE_SCENARIOS.map((scenario) => ({
                    value: scenario.id,
                    label: translateSampleScenario(t, scenario).label,
                  }))}
                  value={activeSample?.id ?? ''}
                  onValueChange={(value: string) => dispatch({ type: 'set-sample', sampleId: value })}
                  placeholder={t('designer.workspace.preview.selectScenarioPlaceholder', { defaultValue: 'Select scenario...' })}
                />
              </div>
              {activeSample && (
                <p className="text-xs text-slate-500" data-automation-id="invoice-designer-preview-sample-description">
                  {translateSampleScenario(t, activeSample).description}
                </p>
              )}
            </div>
          ) : (
            <div className="w-72">
              <AsyncSearchableSelect
                id="invoice-designer-preview-existing-select"
                value={previewState.selectedInvoiceId ?? ''}
                onChange={(value: string) => {
                  if (!value) {
                    dispatch({ type: 'clear-existing-invoice' });
                    return;
                  }
                  dispatch({ type: 'select-existing-invoice', invoiceId: value });
                }}
                loadOptions={loadExistingInvoiceOptions}
                placeholder={t('designer.workspace.preview.searchInvoices', { defaultValue: 'Search invoices...' })}
                searchPlaceholder={t('designer.workspace.preview.searchInvoicesHint', { defaultValue: 'Search by number or client...' })}
                emptyMessage={t('designer.workspace.preview.noInvoicesFound', { defaultValue: 'No invoices found.' })}
                dropdownMode="overlay"
                label={t('designer.workspace.preview.selectInvoice', { defaultValue: 'Select invoice' })}
              />
            </div>
          )}

          {previewState.sourceKind === 'existing' && previewState.isInvoiceDetailLoading && (
            <p
              className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-inset-x py-fact text-xs text-slate-500 dark:text-slate-400"
              data-automation-id="invoice-designer-preview-existing-detail-loading"
            >
              {t('designer.workspace.preview.loadingDetails', { defaultValue: 'Loading invoice details...' })}
            </p>
          )}

          {previewState.sourceKind === 'existing' && previewState.invoiceDetailError && (
            <p
              className="rounded border border-destructive/30 bg-destructive/10 px-inset-x py-fact text-xs text-destructive"
              data-automation-id="invoice-designer-preview-existing-detail-error"
            >
              {previewState.invoiceDetailError}
            </p>
          )}

          {previewState.sourceKind === 'existing' && !previewState.selectedInvoiceId && (
            <p
              className="rounded border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] px-inset-x py-fact text-xs text-slate-500 dark:text-slate-400"
              data-automation-id="invoice-designer-preview-existing-detail-empty"
            >
              {t('designer.workspace.preview.selectInvoiceHint', { defaultValue: 'Select an invoice to preview data-bound output.' })}
            </p>
          )}
        </div>

        <div
          className="rounded-md border border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] p-inset space-y-head"
          data-automation-id="invoice-designer-preview-pipeline-status"
        >
          <div className="flex flex-wrap items-center justify-between gap-toolbar">
            <div className="flex flex-wrap items-center gap-toolbar text-xs text-slate-600 dark:text-slate-400">
              <span className="font-semibold">{t('designer.workspace.preview.shape', { defaultValue: 'Shape' })}</span>
              <Badge
                className="border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] uppercase"
                data-automation-id="invoice-designer-preview-shape-status"
              >
                {statusLabels[displayStatuses.shapeStatus]}
              </Badge>
              <span className="font-semibold">{t('designer.workspace.preview.render', { defaultValue: 'Render' })}</span>
              <Badge
                className="border-slate-200 dark:border-[rgb(var(--color-border-200))] bg-slate-50 dark:bg-[rgb(var(--color-background))] uppercase"
                data-automation-id="invoice-designer-preview-render-status"
              >
                {statusLabels[displayStatuses.renderStatus]}
              </Badge>
            </div>
            <div className="flex items-center gap-toolbar">
              <ViewSwitcher
                aria-label={t('designer.workspace.preview.zoom.label', { defaultValue: 'Preview zoom' })}
                currentView={previewZoomMode}
                onChange={(mode: PreviewZoomMode) => setPreviewZoomMode(mode)}
                options={[
                  {
                    value: 'fit',
                    id: 'invoice-designer-preview-zoom-fit',
                    label: previewZoomMode === 'fit' && previewScale !== null
                      ? t('designer.workspace.preview.zoom.fitWithScale', {
                        defaultValue: 'Fit ({{percent}}%)',
                        percent: Math.round(previewScale * 100),
                      })
                      : t('designer.workspace.preview.zoom.fit', { defaultValue: 'Fit' }),
                  },
                  {
                    value: 'actual',
                    id: 'invoice-designer-preview-zoom-actual',
                    label: t('designer.workspace.preview.zoom.actual', { defaultValue: '100%' }),
                  },
                ]}
              />
              <PreviewLocaleSelect
                id="invoice-designer-preview-locale-select"
                value={previewState.selectedLocale}
                onChange={(locale) => dispatch({ type: 'set-locale', locale })}
                disabled={isPreviewRunning}
              />
              <Button
                id="invoice-designer-preview-rerun-button"
                variant="outline"
                size="sm"
                disabled={!previewData || isPreviewRunning}
                onClick={() => setManualRunNonce((value) => value + 1)}
                data-automation-id="invoice-designer-preview-rerun"
              >
                {t('designer.workspace.preview.rerun', { defaultValue: 'Re-run' })}
              </Button>
            </div>
          </div>

          {authoritativePreview?.compile.status === 'error' && (
            <div
              className="rounded border border-destructive/30 bg-destructive/10 px-inset-x py-fact text-xs text-destructive space-y-fact"
              data-automation-id="invoice-designer-preview-shape-error"
            >
              <p>{authoritativePreview.compile.error ?? t('designer.workspace.preview.errors.shaping', {
                defaultValue: 'Shaping failed.',
              })}</p>
              {authoritativePreview.compile.details && (
                <p className="text-[11px] text-destructive">{authoritativePreview.compile.details}</p>
              )}
            </div>
          )}

          {shapeDiagnostics.length > 0 && (
            <ul
              className="space-y-fact text-xs"
              data-automation-id="invoice-designer-preview-shape-diagnostics-list"
            >
              {shapeDiagnostics.map((diagnostic, index) => (
                <li
                  key={`${diagnostic.raw}-${index}`}
                  className="rounded border border-warning/30 bg-warning/10 px-inset-x py-fact text-warning"
                  data-automation-id="invoice-designer-preview-shape-diagnostic-item"
                >
                  <span className="font-semibold uppercase">{t(`designer.workspace.preview.severities.${diagnostic.severity}`, { defaultValue: diagnostic.severity })}</span>{' '}
                  <span>{diagnostic.message}</span>
                  {diagnostic.code && <span className="text-amber-700"> [{diagnostic.code}]</span>}
                  {diagnostic.path && <span className="text-amber-700"> path: {diagnostic.path}</span>}
                  {diagnostic.operationId && <span className="text-amber-700"> op: {diagnostic.operationId}</span>}
                  {diagnostic.nodeId && <span className="text-amber-700"> (node: {diagnostic.nodeId})</span>}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div
          className="border dark:border-[rgb(var(--color-border-200))] rounded overflow-hidden bg-white dark:bg-[rgb(var(--color-card))] min-h-80"
          data-automation-id="invoice-designer-preview-render-output"
        >
          {!previewData && (
            <div className="p-card text-sm text-slate-500" data-automation-id="invoice-designer-preview-empty-state">
              {t('designer.workspace.preview.emptyState', { defaultValue: 'Select sample or existing invoice data to generate an authoritative preview.' })}
            </div>
          )}

          {previewData && isPreviewRunning && (
            <div className="p-card text-sm text-slate-500" data-automation-id="invoice-designer-preview-loading-state">
              {t('designer.workspace.preview.loadingPreview', { defaultValue: 'Shaping and rendering preview...' })}
            </div>
          )}

          {previewData && !previewTemplate && (
            <Alert
              variant="destructive"
              className="rounded-none border-x-0 border-b-0"
              data-automation-id="invoice-designer-preview-render-error"
            >
              <AlertDescription className="text-sm">
                {t('designer.workspace.preview.templateError', { defaultValue: 'Preview template could not be generated from the current workspace.' })}
              </AlertDescription>
            </Alert>
          )}

          {previewData && previewTemplate && authoritativePreview?.render.status === 'error' && (
            <Alert
              variant="destructive"
              className="rounded-none border-x-0 border-b-0"
              data-automation-id="invoice-designer-preview-render-error"
            >
              <AlertDescription className="text-sm">
                {authoritativePreview.render.error ?? t('designer.workspace.preview.renderError', { defaultValue: 'Preview rendering failed.' })}
              </AlertDescription>
            </Alert>
          )}

          {previewData && previewTemplate && authoritativeDocumentHtml && (
            <div className="p-inset" data-automation-id="invoice-designer-preview-render-template">
              <PreviewSheetFrame
                title={t('designer.workspace.preview.frameTitle', { defaultValue: 'Invoice preview' })}
                html={authoritativeDocumentHtml}
                zoomMode={previewZoomMode}
                onScaleChange={setPreviewScale}
                automationId="invoice-designer-preview-frame"
              />
            </div>
          )}
        </div>
      </TabsContent>
    </Tabs>
  );
};
