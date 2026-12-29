'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type {
  IOpportunityDetail,
  IOpportunityFollowUpDraft,
  IProjectTemplate,
  IStatus,
  OpportunityConfidence,
  OpportunityLossReason,
  OpportunityStage,
} from '@alga-psa/types';
import { getProjectStatuses, getTemplates } from '@alga-psa/projects/actions';
import {
  amendOpportunityDeclaration,
  declareOpportunityStage,
  deleteOpportunity,
  listCitableSourcesForOpportunity,
  getOpportunity,
  linkQuoteToOpportunity,
  listLinkableQuotesForOpportunity,
  loseOpportunity,
  unlinkQuoteFromOpportunity,
  updateOpportunity,
  winOpportunity,
} from '../../actions/opportunityActions';
import type { LinkableOpportunityQuote } from '../../actions/opportunityActions';
import { OpportunityDetailView } from './OpportunityDetailView';
import { OpportunityPlanPanel } from './OpportunityPlanPanel';
import {
  assignOpportunityOwner,
  listOpportunityAssignees,
  updateOpportunityNextAction,
  type OpportunityStepAssignee,
} from '../../actions/opportunityStepActions';
import { LoseOpportunityDialog } from '../dialogs/LoseOpportunityDialog';
import { EditValuesDialog } from '../dialogs/EditValuesDialog';
import { EditOpportunityDialog } from '../dialogs/EditOpportunityDialog';
import { DraftEditorDialog } from '../dialogs/DraftEditorDialog';
import { DeclareStageDialog, type DeclarationDialogContent } from '../dialogs/DeclareStageDialog';
import { OpportunityCitationDocument } from './OpportunityCitationDocument';

const formatQuoteAmount = (quote: LinkableOpportunityQuote) =>
  formatCurrencyFromMinorUnits(quote.total_amount, undefined, quote.currency_code);

export interface OpportunityDraftingCallbacks {
  generate: (opportunityId: string, request: {
    instructions: string;
    current_draft?: IOpportunityFollowUpDraft;
  }) => Promise<IOpportunityFollowUpDraft>;
  getRecipient: (opportunityId: string) => Promise<string | null>;
  send: (opportunityId: string, input: { subject: string; body: string }) => Promise<{
    recipient: string;
    messageId: string | null;
  }>;
}

/** Client host for the detail screen: wires the view to server actions. */
export function OpportunityDetailHost({
  detail: initialDetail,
  drafting,
  autoOpenDraft = false,
  commitments,
  activity,
  returnTab,
  onOpenInteraction,
  isInDrawer = false,
}: {
  detail: IOpportunityDetail;
  /** Injected by the host app only when the tenant's AI module allows drafting. */
  drafting?: OpportunityDraftingCallbacks;
  /** Deep link from the queue's "Review the draft" primary. */
  autoOpenDraft?: boolean;
  /** EE commitments ledger section, injected when the management tier allows it. */
  commitments?: ReactNode;
  /** Notes & interactions feed, injected by the server-app layer (clients package boundary). */
  activity?: ReactNode;
  returnTab?: string;
  /**
   * Opens an interaction in the host app's interaction drawer. Injected by the
   * server-app layer (the interaction UI lives in a package this one must not
   * depend on); without it a cited interaction renders as plain text.
   */
  onOpenInteraction?: (interactionId: string) => void;
  /** Rendered inside the shared drawer: no back-to-list escape hatch. */
  isInDrawer?: boolean;
}) {
  const { t } = useTranslation('msp/opportunities');
  const router = useRouter();
  // The host owns the detail it renders. On the full page the server component
  // re-fetches on router.refresh() and the prop effect below re-syncs; in the
  // drawer no server component re-renders, so the host re-fetches for itself.
  const [detail, setDetail] = useState<IOpportunityDetail>(initialDetail);
  useRecordCrumb(detail.title);
  const [loseOpen, setLoseOpen] = useState(false);
  const [winOpen, setWinOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [winning, setWinning] = useState(false);
  const [winChoicesLoading, setWinChoicesLoading] = useState(false);
  const [projectTemplates, setProjectTemplates] = useState<IProjectTemplate[]>([]);
  const [projectStatuses, setProjectStatuses] = useState<IStatus[]>([]);
  const [winProjectTemplateId, setWinProjectTemplateId] = useState('');
  const [winProjectStatusId, setWinProjectStatusId] = useState('');
  const [winProjectName, setWinProjectName] = useState(detail.title);
  const [winProjectStartDate, setWinProjectStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [winConvertQuoteId, setWinConvertQuoteId] = useState('');
  const [valuesOpen, setValuesOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [linkQuoteOpen, setLinkQuoteOpen] = useState(false);
  const [linkableQuotes, setLinkableQuotes] = useState<LinkableOpportunityQuote[]>([]);
  const [selectedQuoteId, setSelectedQuoteId] = useState('');
  const [linkingQuote, setLinkingQuote] = useState(false);
  const [draftOpen, setDraftOpen] = useState(Boolean(drafting && autoOpenDraft));
  const [assignees, setAssignees] = useState<OpportunityStepAssignee[]>([]);
  // One dialog, two jobs: declare moves the deal to a stage; edit changes what a reached stage says.
  const [declarationDialog, setDeclarationDialog] = useState<{ mode: 'declare' | 'edit'; stage: Exclude<OpportunityStage, 'won' | 'lost'> } | null>(null);
  const [citedDocumentId, setCitedDocumentId] = useState<string | null>(null);

  const refresh = useCallback(() => {
    if (isInDrawer) {
      // The drawer rendered a client-only element: nothing above this host can
      // re-fetch, so a mutation must re-run getOpportunity here or the spine,
      // values, and status go stale.
      getOpportunity(initialDetail.opportunity_id)
        .then(setDetail)
        .catch(() => router.refresh());
      return;
    }
    router.refresh();
  }, [isInDrawer, initialDetail.opportunity_id, router]);

  // A server re-render (full page after router.refresh()) supersedes whatever
  // this host fetched for itself.
  useEffect(() => {
    setDetail(initialDetail);
  }, [initialDetail]);

  // Accepted linked quotes can be converted to a draft agreement as part of
  // marking the deal won (winOpportunity → prepareOpportunityWinConversions).
  const acceptedLinkedQuotes = detail.linked_quotes.filter((q) => q.status === 'accepted');

  useEffect(() => {
    setWinProjectName(detail.title);
  }, [detail.opportunity_id, detail.title]);

  useEffect(() => {
    let active = true;
    listOpportunityAssignees()
      .then((rows) => {
        if (active) setAssignees(rows);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!winOpen) return;
    let active = true;
    setWinChoicesLoading(true);
    Promise.all([getTemplates(), getProjectStatuses()])
      .then(([templates, statuses]) => {
        if (!active) return;
        setProjectTemplates(templates);
        if (Array.isArray(statuses)) {
          setProjectStatuses(statuses);
          setWinProjectStatusId(statuses[0]?.status_id ?? '');
        }
      })
      .catch((error) => {
        if (active) toast.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setWinChoicesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [winOpen]);

  const run = async (fn: () => Promise<unknown>, successMessage: string) => {
    try {
      const result = await fn();
      if (isActionPermissionError(result)) throw new Error(getErrorMessage(result));
      toast.success(successMessage);
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  /**
   * Fire-and-forget variant for controls with no dialog to keep open: `run`
   * has already toasted the failure, so swallow the rethrow rather than leave
   * an unhandled rejection behind.
   */
  const runQuietly = (fn: () => Promise<unknown>, successMessage: string) => {
    run(fn, successMessage).catch(() => {});
  };

  const stageLabelFor = (stage: Exclude<OpportunityStage, 'won' | 'lost'>) =>
    t(`opportunities.stage.${stage}`, stage.charAt(0).toUpperCase() + stage.slice(1));

  /**
   * Setting the stage from the plan's spine — the same declaration the board
   * makes. A rung click opens the declare dialog, where a supporting source is
   * optional.
   */
  const declareStage = (stage: Exclude<OpportunityStage, 'won' | 'lost'>) => setDeclarationDialog({ mode: 'declare', stage });

  const submitDeclaration = async (content: DeclarationDialogContent) => {
    if (!declarationDialog) return;
    const { stage } = declarationDialog;
    await run(
      () => declareOpportunityStage(detail.opportunity_id, stage, content),
      t('opportunities.toast.stageSet', 'Stage set to {{stage}}', { stage: stageLabelFor(stage) }),
    );
  };

  /** Edits what a reached stage says. The deal does not move. */
  const submitEvidenceEdit = async (content: DeclarationDialogContent) => {
    if (!declarationDialog || declarationDialog.stage === 'identified') return;
    const checkpoint = declarationDialog.stage;
    await run(
      () => amendOpportunityDeclaration(detail.opportunity_id, checkpoint, content),
      t('opportunities.toast.evidenceSaved', 'Evidence saved'),
    );
  };

  const editingDeclaration = declarationDialog?.mode === 'edit'
    ? detail.ladder.find((step) => step.checkpoint === declarationDialog.stage)?.declaration ?? null
    : null;

  const openCitation = (type: 'interaction' | 'document', id: string) => {
    if (type === 'interaction') onOpenInteraction?.(id);
    else setCitedDocumentId(id);
  };

  return (
    <>
      <OpportunityDetailView
        detail={detail}
        back={isInDrawer ? null : (
          <BackNav
            id="opportunity-back-to-list"
            href={`/msp/opportunities?tab=${encodeURIComponent(returnTab ?? 'queue')}`}
            backTo="opportunities"
          />
        )}
        timeline={
          <OpportunityPlanPanel
            opportunityId={detail.opportunity_id}
            stage={detail.stage}
            ladder={detail.ladder}
            isOpen={detail.status === 'open'}
            assignees={assignees}
            refreshKey={detail.updated_at}
            onStageSelect={detail.status === 'open' ? declareStage : undefined}
            onOpenCitation={openCitation}
            canOpenInteraction={Boolean(onOpenInteraction)}
            onEditEvidence={(stage) => setDeclarationDialog({ mode: 'edit', stage })}
            onChanged={refresh}
          />
        }
        commitments={commitments}
        activity={activity}
        assignees={assignees}
        onDocumentsChanged={refresh}
        onAssignOwner={(id, userId) =>
          runQuietly(() => assignOpportunityOwner(id, userId), t('opportunities.toast.ownerAssigned', 'Owner updated'))
        }
        onEditValues={() => setValuesOpen(true)}
        onEditDetails={() => setEditOpen(true)}
        onDraftFollowUp={drafting ? () => setDraftOpen(true) : undefined}
        onConfidenceChange={(id, confidence: OpportunityConfidence) =>
          runQuietly(() => updateOpportunity(id, { confidence }), t('opportunities.toast.confidenceSaved', 'Confidence updated'))
        }
        onWin={() => setWinOpen(true)}
        onLose={() => setLoseOpen(true)}
        onDelete={() => setDeleteOpen(true)}
        onCreateQuote={() => {
          const params = new URLSearchParams({
            tab: 'quotes',
            quoteId: 'new',
            opportunityId: detail.opportunity_id,
            clientId: detail.client_id,
            title: t('opportunities.detail.quoteTitle', 'Quote for {{title}}', {
              title: detail.title,
            }),
          });
          if (detail.contact_id) params.set('contactId', detail.contact_id);
          router.push(`/msp/billing?${params.toString()}`);
        }}
        onLinkQuote={async () => {
          try {
            const quotes = await listLinkableQuotesForOpportunity(detail.opportunity_id);
            setLinkableQuotes(quotes);
            setSelectedQuoteId(quotes[0]?.quote_id ?? '');
            setLinkQuoteOpen(true);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err));
          }
        }}
        onOpenQuote={(quoteId) => router.push(`/msp/billing?tab=quotes&quoteId=${quoteId}&mode=edit`)}
        onUnlinkQuote={(quoteId) => runQuietly(
          () => unlinkQuoteFromOpportunity(detail.opportunity_id, quoteId),
          t('opportunities.toast.quoteUnlinked', 'Quote unlinked'),
        )}
      />

      <DeclareStageDialog
        isOpen={declarationDialog !== null}
        mode={declarationDialog?.mode ?? 'declare'}
        stageLabel={declarationDialog ? stageLabelFor(declarationDialog.stage) : ''}
        initialNote={editingDeclaration?.note ?? null}
        initialSources={(editingDeclaration?.citations ?? []).map((citation) => ({
          type: citation.type,
          id: citation.id,
          label: citation.label,
          missing: citation.missing,
        }))}
        loadSources={() => listCitableSourcesForOpportunity(detail.opportunity_id)}
        onClose={() => setDeclarationDialog(null)}
        onSubmit={declarationDialog?.mode === 'edit' ? submitEvidenceEdit : submitDeclaration}
      />
      {citedDocumentId ? (
        <OpportunityCitationDocument
          opportunityId={detail.opportunity_id}
          documentId={citedDocumentId}
          onClose={() => setCitedDocumentId(null)}
        />
      ) : null}

      <Dialog
        id="opportunity-link-quote-dialog"
        isOpen={linkQuoteOpen}
        onClose={() => setLinkQuoteOpen(false)}
        title={t('opportunities.linkQuoteDialog.title', 'Link an existing quote')}
      >
        <div className="space-y-4 pt-1">
          {linkableQuotes.length === 0 ? (
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('opportunities.linkQuoteDialog.empty', 'No unlinked quotes are available for this client.')}
            </p>
          ) : (
            <CustomSelect
              id="opportunity-link-quote-select"
              value={selectedQuoteId}
              onValueChange={setSelectedQuoteId}
              options={linkableQuotes.map((quote) => ({
                value: quote.quote_id,
                label: `${quote.quote_number} · ${quote.title} · ${formatQuoteAmount(quote)}`,
              }))}
            />
          )}
          <div className="flex justify-end gap-2">
            <Button id="opportunity-link-quote-cancel" variant="ghost" size="sm" onClick={() => setLinkQuoteOpen(false)} disabled={linkingQuote}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              id="opportunity-link-quote-confirm"
              size="sm"
              disabled={!selectedQuoteId || linkingQuote}
              onClick={async () => {
                setLinkingQuote(true);
                try {
                  await linkQuoteToOpportunity(detail.opportunity_id, selectedQuoteId);
                  toast.success(t('opportunities.toast.quoteLinked', 'Quote linked'));
                  setLinkQuoteOpen(false);
                  refresh();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err));
                } finally {
                  setLinkingQuote(false);
                }
              }}
            >
              {t('opportunities.linkQuoteDialog.confirm', 'Link quote')}
            </Button>
          </div>
        </div>
      </Dialog>

      {drafting ? (
        <DraftEditorDialog
          isOpen={draftOpen}
          onClose={() => setDraftOpen(false)}
          onGenerate={(request) => drafting.generate(detail.opportunity_id, request)}
          onGetRecipient={() => drafting.getRecipient(detail.opportunity_id)}
          onSend={async (input) => {
            const result = await drafting.send(detail.opportunity_id, input);
            refresh();
            return result;
          }}
        />
      ) : null}
      <EditOpportunityDialog
        isOpen={editOpen}
        onClose={() => setEditOpen(false)}
        initial={{
          title: detail.title,
          opportunity_type: detail.opportunity_type,
          next_action: detail.next_action ?? '',
          next_action_due: detail.next_action_due ?? new Date().toISOString(),
          expected_close_date: detail.expected_close_date?.slice(0, 10) ?? null,
        }}
        onSubmit={({ next_action, next_action_due, ...rest }) =>
          run(async () => {
            // The next-action fields ride the current step; the rest are plain columns.
            await updateOpportunity(detail.opportunity_id, rest);
            await updateOpportunityNextAction(detail.opportunity_id, { next_action, next_action_due });
          }, t('opportunities.toast.detailsSaved', 'Opportunity updated'))
        }
      />
      <EditValuesDialog
        isOpen={valuesOpen}
        onClose={() => setValuesOpen(false)}
        currencyCode={detail.currency_code}
        initial={{ mrr_cents: detail.mrr_cents, nrr_cents: detail.nrr_cents, hardware_cents: detail.hardware_cents }}
        onSubmit={(values) =>
          run(() => updateOpportunity(detail.opportunity_id, values), t('opportunities.toast.valuesSaved', 'Value updated'))
        }
      />
      <LoseOpportunityDialog
        isOpen={loseOpen}
        onClose={() => setLoseOpen(false)}
        onSubmit={(input: { loss_reason: OpportunityLossReason; loss_notes?: string; lost_to?: string }) =>
          run(() => loseOpportunity(detail.opportunity_id, input), t('opportunities.toast.lost', 'Marked lost'))
        }
      />
      <Dialog
        id="opportunity-delete-dialog"
        isOpen={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t('opportunities.deleteDialog.title', 'Delete opportunity')}
      >
        <div className="space-y-4 pt-1">
          <p className="text-sm text-[rgb(var(--color-text-700))]">
            {t(
              'opportunities.deleteDialog.body',
              'Delete {{number}} permanently? This cannot be undone. Opportunities with linked quotes cannot be deleted.',
              { number: detail.opportunity_number }
            )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              id="opportunity-delete-cancel"
              variant="ghost"
              size="sm"
              onClick={() => setDeleteOpen(false)}
              disabled={deleting}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              id="opportunity-delete-confirm"
              variant="destructive"
              size="sm"
              disabled={deleting}
              onClick={async () => {
                setDeleting(true);
                try {
                  await deleteOpportunity(detail.opportunity_id);
                  toast.success(t('opportunities.toast.deleted', 'Opportunity deleted'));
                  router.push('/msp/opportunities');
                  router.refresh();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err));
                } finally {
                  setDeleting(false);
                }
              }}
            >
              {t('common.delete', 'Delete')}
            </Button>
          </div>
        </div>
      </Dialog>
      <Dialog
        id="opportunity-win-dialog"
        isOpen={winOpen}
        onClose={() => setWinOpen(false)}
        title={t('opportunities.winDialog.title', 'Mark won')}
      >
        <div className="space-y-4 pt-1">
          <p className="text-sm text-[rgb(var(--color-text-700))]">
            {detail.client_lifecycle_status === 'prospect'
              ? t(
                  'opportunities.winDialog.bodyProspect',
                  '{{client}} becomes an active client.',
                  { client: detail.client_name }
                )
              : t('opportunities.winDialog.body', 'The deal closes as won.')}
            {' '}
            {acceptedLinkedQuotes.length > 0
              ? t(
                  'opportunities.winDialog.nextConvert',
                  'Convert the accepted quote to an agreement below, or from the quote screen afterward.'
                )
              : t(
                  'opportunities.winDialog.nextSendQuote',
                  'No accepted quote is linked yet. Send the quote and get it approved, then convert it to an agreement. You can still mark this won now.'
                )}
          </p>
          <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] p-3">
            {acceptedLinkedQuotes.length > 0 ? (
              <div>
                <Label htmlFor="opportunity-win-convert-quote">
                  {t('opportunities.winDialog.convertQuote', 'Convert an accepted quote to a draft agreement (optional)')}
                </Label>
                <CustomSelect
                  id="opportunity-win-convert-quote"
                  value={winConvertQuoteId}
                  onValueChange={setWinConvertQuoteId}
                  disabled={winning}
                  options={[
                    { value: '', label: t('opportunities.winDialog.noConvertQuote', 'Do not convert a quote') },
                    ...acceptedLinkedQuotes.map((q) => ({
                      value: q.quote_id,
                      label: `${q.quote_number} · ${formatCurrencyFromMinorUnits(q.total_amount, undefined, q.currency_code)}`,
                    })),
                  ]}
                />
              </div>
            ) : null}
            <div>
              <Label htmlFor="opportunity-win-project-template">
                {t('opportunities.winDialog.projectTemplate', 'Create an onboarding project (optional)')}
              </Label>
              <CustomSelect
                id="opportunity-win-project-template"
                value={winProjectTemplateId}
                onValueChange={setWinProjectTemplateId}
                disabled={winChoicesLoading}
                options={[
                  { value: '', label: t('opportunities.winDialog.noProject', 'Do not create a project') },
                  ...projectTemplates.map((template) => ({
                    value: template.template_id,
                    label: template.template_name,
                  })),
                ]}
              />
            </div>
            {winProjectTemplateId ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <Label htmlFor="opportunity-win-project-name">
                    {t('opportunities.winDialog.projectName', 'Project name')}
                  </Label>
                  <Input
                    id="opportunity-win-project-name"
                    value={winProjectName}
                    onChange={(event) => setWinProjectName(event.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="opportunity-win-project-status">
                    {t('opportunities.winDialog.projectStatus', 'Initial status')}
                  </Label>
                  <CustomSelect
                    id="opportunity-win-project-status"
                    value={winProjectStatusId}
                    onValueChange={setWinProjectStatusId}
                    options={projectStatuses.map((status) => ({
                      value: status.status_id,
                      label: status.name,
                    }))}
                  />
                </div>
                <div>
                  <Label htmlFor="opportunity-win-project-start">
                    {t('opportunities.winDialog.projectStart', 'Start date')}
                  </Label>
                  <DatePicker
                    id="opportunity-win-project-start"
                    label={t('opportunities.winDialog.projectStart', 'Start date')}
                    placeholder={t('opportunities.winDialog.projectStart', 'Start date')}
                    clearable
                    className="w-full"
                    value={dateFromString(winProjectStartDate)}
                    onChange={(date) => setWinProjectStartDate(dateToString(date))}
                  />
                </div>
              </div>
            ) : null}
          </div>
          <div className="flex justify-end gap-2">
            <Button id="opportunity-win-cancel" variant="ghost" size="sm" onClick={() => setWinOpen(false)} disabled={winning}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              id="opportunity-win-confirm"
              size="sm"
              disabled={winning || Boolean(winProjectTemplateId && !winProjectName.trim())}
              onClick={async () => {
                setWinning(true);
                try {
                  await run(
                    () => winOpportunity(detail.opportunity_id, {
                      ...(winProjectTemplateId ? {
                        project_template_id: winProjectTemplateId,
                        project_name: winProjectName.trim(),
                        project_status_id: winProjectStatusId || undefined,
                        project_start_date: winProjectStartDate || undefined,
                      } : {}),
                      ...(winConvertQuoteId ? { convert_quote_id: winConvertQuoteId } : {}),
                    }),
                    t('opportunities.toast.won', 'Won'),
                  );
                  setWinOpen(false);
                } catch {
                  // Already toasted by run; the dialog stays open for a retry.
                } finally {
                  setWinning(false);
                }
              }}
            >
              {t('opportunities.winDialog.confirm', 'Mark won')}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
