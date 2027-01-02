'use client';

import type { ServiceRequestSubmissionExecutionStatus } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useDrawer } from '@alga-psa/ui';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Eye, PencilRuler, Trash2 } from 'lucide-react';
import { getFieldElementKind } from '@alga-psa/ui/form-fields';
import {
  cancelServiceRequestDefinitionSubmissionAction,
  deleteServiceRequestDefinitionSubmissionAction,
  getServiceRequestDefinitionSubmissionDetailAction,
  getServiceRequestDefinitionEditorDataAction,
  getServiceRequestSubmissionPaymentLinkAction,
  getServiceRequestTicketRoutingBoardDataAction,
  getServiceRequestTicketRoutingReferenceDataAction,
  listServiceRequestDefinitionSubmissionsAction,
  publishServiceRequestDefinitionAction,
  saveServiceRequestDefinitionDraftAction,
  searchLinkedServicesForDefinitionAction,
  updateServiceRequestBasicsAction,
  updateServiceRequestFormBehaviorConfigAction,
  updateServiceRequestFormBehaviorProviderAction,
  updateServiceRequestExecutionConfigAction,
  setLinkedServiceForDefinitionAction,
  updateServiceRequestExecutionProviderAction,
  updateServiceRequestAudienceAction,
  updateServiceRequestVisibilityProviderAction,
  validateServiceRequestDefinitionForPublishAction,
} from './actions';
import { AdvancedFormBehaviorHelp } from './AdvancedFormBehaviorHelp';
import { DeleteServiceRequestDefinitionDialog } from './DeleteServiceRequestDefinitionDialog';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Card } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import MspTicketDetailsContainerClient from '@alga-psa/msp-composition/tickets/MspTicketDetailsContainerClient';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TFunction } from 'i18next';
import { ServiceRequestCard } from '../../client-portal/request-services/ServiceRequestCard';
import { ServiceRequestFormRenderer } from '../../../components/service-requests/ServiceRequestFormRenderer';
import {
  SubmissionAnswerList,
  type SubmissionAnswerAttachment,
} from '../../../components/service-requests/SubmissionAnswerList';
import { ServiceRequestIconPicker } from './ServiceRequestIconPicker';
import { AnswerMappingSection } from './AnswerMappingSection';
import {
  ServiceRequestAudienceEditor,
  type ServiceRequestAudienceValue,
  type ServiceRequestAudienceInitialValue,
} from './ServiceRequestAudienceEditor';
import { SubmissionMappingPanel } from './SubmissionMappingPanel';
import { PaymentLinkActions } from './PaymentLinkActions';
import { SERVICE_REQUEST_ICON_OPTIONS } from '../../../lib/service-requests/iconCatalog';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { PrioritySelect } from '@alga-psa/ui/components/tickets/PrioritySelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { CategoryPicker } from '@alga-psa/tickets/components';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { calculateItilPriority, ItilLabels } from '@alga-psa/tickets/lib/itilUtils';
import type { IBoard, IPriority, ITicketCategory, ITicketStatus, IUser } from '@alga-psa/types';
import { getSurveyTicketSummary } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import { TemplateTokenInput } from '@alga-psa/ui/components/TemplateTokenInput';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';
import {
  buildTicketRoutingExecutionConfig,
  getServiceRequestDraftLifecycleLabel,
  resolveTicketSubjectTemplate,
} from '../../../lib/service-requests/editorHelpers';
import {
  normalizeBasicFormSchema,
  type BasicFormField,
} from '../../../lib/service-requests/formSchema';
import type {
  ServiceRequestPaymentLink,
  ServiceRequestSubmissionDeleteBlockedReasonCode,
} from '../../../lib/service-requests/providers/contracts';
import {
  findUnknownServiceRequestTemplateTokens,
  getServiceRequestTemplateFields,
} from '../../../lib/service-requests/ticketTextTemplate';
import { filterPrioritiesForBoard, getDefaultPriorityId } from '@alga-psa/tickets/lib/boardDefaultPriority';

// Run ids are UUIDs; other providers (e.g. Stripe) store non-UUID references in the same column.
const WORKFLOW_RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EditorData {
  definitionId: string;
  lifecycleState: 'draft' | 'published' | 'archived';
  basics: {
    name: string;
    description: string | null;
    icon: string | null;
    categoryId: string | null;
    categoryName: string | null;
    sortOrder: number;
    availableCategories: Array<{
      categoryId: string;
      categoryName: string;
    }>;
  };
  linkage: {
    linkedServiceId: string | null;
    linkedServiceName: string | null;
  };
  form: {
    schema: Record<string, unknown>;
  };
  execution: {
    executionProvider: string;
    executionConfig: Record<string, unknown>;
    formBehaviorProvider: string;
    formBehaviorConfig: Record<string, unknown>;
    visibilityProvider: string;
    visibilityConfig: Record<string, unknown>;
    audience: ServiceRequestAudienceInitialValue;
    removedAudienceReferences: string[];
    availableExecutionProviders: Array<{
      key: string;
      displayName: string;
      executionMode: string;
    }>;
    availableFormBehaviorProviders: Array<{
      key: string;
      displayName: string;
    }>;
    availableVisibilityProviders: Array<{
      key: string;
      displayName: string;
    }>;
    showWorkflowExecutionConfigPanel: boolean;
    showAdvancedFormBehaviorConfigPanel: boolean;
  };
  publish: {
    publishedVersionNumber: number | null;
    publishedAt: string | Date | null;
    draftUpdatedAt: string | Date;
  };
}

interface DefinitionSubmissionRow {
  submission_id: string;
  request_name: string;
  requester_user_id: string | null;
  client_id: string;
  contact_id: string | null;
  execution_status: ServiceRequestSubmissionExecutionStatus;
  created_ticket_id: string | null;
  workflow_execution_id: string | null;
  submitted_at: string | Date;
}

interface DefinitionSubmissionAuditEvent {
  audit_id: string;
  operation: string;
  user_id: string | null;
  actor_name: string | null;
  timestamp: string | Date;
  details: Record<string, unknown>;
}

interface DefinitionSubmissionDetail extends DefinitionSubmissionRow {
  definition_id: string;
  definition_version_id: string;
  definition_version_number: number;
  submitted_payload: Record<string, unknown>;
  execution_error_summary: string | null;
  requester_user_name: string | null;
  client_name: string | null;
  contact_name: string | null;
  created_ticket_display: string | null;
  form_schema_snapshot: Record<string, unknown> | null;
  /** Names for lookup answers, keyed by field key; the payload holds the ids. */
  lookup_labels: Record<string, string>;
  attachments: SubmissionAnswerAttachment[];
  audit_events: DefinitionSubmissionAuditEvent[];
}

function FieldRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[180px_1fr] gap-block text-sm">
      <div className="font-medium text-[rgb(var(--color-text-700))]">{label}</div>
      <div className="text-[rgb(var(--color-text-900))] break-words">{value}</div>
    </div>
  );
}

function SubmissionPaymentLinkCell({
  definitionId,
  submissionId,
}: {
  definitionId: string;
  submissionId: string;
}) {
  const { t } = useTranslation('msp/service-requests');
  const [loading, setLoading] = useState(false);
  const [paymentLink, setPaymentLink] = useState<ServiceRequestPaymentLink | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const activeSubmissionRef = React.useRef(submissionId);

  useEffect(() => {
    activeSubmissionRef.current = submissionId;
    setLoading(false);
    setPaymentLink(null);
    setUnavailable(false);
  }, [submissionId]);

  const handleLoad = async () => {
    const requestedSubmissionId = submissionId;
    setLoading(true);
    setUnavailable(false);
    try {
      const link = await getServiceRequestSubmissionPaymentLinkAction(definitionId, requestedSubmissionId);
      if (activeSubmissionRef.current !== requestedSubmissionId) return;
      if (link) {
        setPaymentLink(link);
        setUnavailable(false);
      } else {
        setPaymentLink(null);
        setUnavailable(true);
      }
    } catch {
      if (activeSubmissionRef.current !== requestedSubmissionId) return;
      setPaymentLink(null);
      setUnavailable(true);
    } finally {
      if (activeSubmissionRef.current === requestedSubmissionId) {
        setLoading(false);
      }
    }
  };

  if (paymentLink) {
    return (
      <PaymentLinkActions
        paymentLink={paymentLink}
        idPrefix="service-request-submission-payment-link"
      />
    );
  }

  return (
    <div className="space-y-head">
      <Button
        id="service-request-submission-get-payment-link-button"
        type="button"
        variant="outline"
        size="sm"
        disabled={loading}
        onClick={handleLoad}
      >
        {loading
          ? t('editor.submissions.loadingPaymentLink', { defaultValue: 'Loading payment link…' })
          : unavailable
            ? t('editor.submissions.retryPaymentLink', { defaultValue: 'Try again' })
            : t('editor.submissions.getPaymentLink', { defaultValue: 'Get payment link' })}
      </Button>
      {unavailable && (
        <p role="alert" className="text-xs text-[rgb(var(--color-text-600))]">
          {t('editor.submissions.paymentLinkUnavailable', {
            defaultValue:
              'The payment link is unavailable. The checkout may have expired or been paid, or Stripe could not be reached.',
          })}
        </p>
      )}
    </div>
  );
}

/** The schema the summary and the preview read; the builder owns editing it. */
type FormField = BasicFormField;

interface TicketRoutingBoardConfig {
  category_type: 'custom' | 'itil';
  priority_type: 'custom' | 'itil';
}

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

function getSchemaFields(schema: Record<string, unknown>): FormField[] {
  const fields = schema.fields;
  if (!Array.isArray(fields)) {
    return [];
  }
  return fields.filter(
    (field): field is FormField => Boolean(field && typeof field === 'object')
  );
}

function getSelectedIconLabel(iconValue: string, t: TFunction): string {
  const match = SERVICE_REQUEST_ICON_OPTIONS.find((option) => option.value === iconValue);
  if (match) {
    return t(`icons.${match.value}`, { defaultValue: match.label });
  }
  return t('editor.basics.noIconSelected');
}

function getDefaultStatus(statuses: ITicketStatus[]): ITicketStatus | null {
  const openStatuses = statuses.filter((status) => !status.is_closed);

  return (
    openStatuses.find((status) => Boolean((status as ITicketStatus & { is_default?: boolean }).is_default)) ||
    openStatuses[0] ||
    statuses.find((status) => Boolean((status as ITicketStatus & { is_default?: boolean }).is_default)) ||
    statuses[0] ||
    null
  );
}

function deriveSelectedRoutingCategories(config: {
  categoryId: string;
  subcategoryId: string;
}): string[] {
  if (config.subcategoryId) {
    return [config.subcategoryId];
  }
  if (config.categoryId) {
    return [config.categoryId];
  }
  return [];
}

const VALIDATION_ERROR_KEY_MAP: Record<string, string> = {
  'Name is required': 'nameRequired',
  'Linked service no longer exists': 'linkedServiceMissing',
  'Execution: Ticket routing board is required': 'executionBoardRequired',
  'Execution: Ticket routing status is required': 'executionStatusRequired',
  'Execution: Ticket routing priority is required': 'executionPriorityRequired',
  'Execution: Ticket routing requires both ITIL impact and urgency when priority is not set':
    'executionItilImpactUrgencyMismatch',
};

function translateValidationError(error: string, t: TFunction): string {
  const known = VALIDATION_ERROR_KEY_MAP[error];
  if (known) {
    return t(`editor.publishSection.errors.${known}`, { defaultValue: error });
  }

  const unknownProviderMatch = error.match(/^Unknown (execution|form behavior|visibility) provider: (.+)$/);
  if (unknownProviderMatch) {
    const [, kind, key] = unknownProviderMatch;
    const mapped =
      kind === 'execution'
        ? 'unknownExecutionProvider'
        : kind === 'form behavior'
          ? 'unknownFormBehaviorProvider'
          : 'unknownVisibilityProvider';
    return t(`editor.publishSection.errors.${mapped}`, { key, defaultValue: error });
  }

  return error;
}

/**
 * A provider's refusal to lose a submission arrives as a code plus English prose. The map is
 * a total Record over the union, so a new refusal cannot ship without a translated message;
 * the server's English only shows if a locale file is missing the key.
 */
const SUBMISSION_DELETE_BLOCKED_KEY_MAP: Record<ServiceRequestSubmissionDeleteBlockedReasonCode, string> = {
  LICENSE_ORDER_CHECKOUT_IN_FLIGHT: 'licenseOrderCheckoutInFlight',
  LICENSE_ORDER_LICENSE_ISSUED: 'licenseOrderLicenseIssued',
};

function translateSubmissionDeleteBlocked(
  result: { blockedReasonCode?: ServiceRequestSubmissionDeleteBlockedReasonCode; blockedReason?: string },
  t: TFunction
): string | null {
  const mapped = result.blockedReasonCode
    ? SUBMISSION_DELETE_BLOCKED_KEY_MAP[result.blockedReasonCode]
    : undefined;
  if (mapped) {
    return t(`editor.submissions.deleteBlockedReasons.${mapped}`, {
      defaultValue: result.blockedReason ?? '',
    });
  }
  return result.blockedReason ?? null;
}

/** The submission's execution status in the reader's language; an unknown value reads as itself. */
function submissionStatusLabel(status: string, t: TFunction): string {
  return t(`editor.submissions.statuses.${status}`, { defaultValue: status });
}

function buildItilImpactOptions(t: TFunction): SelectOption[] {
  return ['1', '2', '3', '4', '5'].map((value) => ({
    value,
    label: t(`editor.execution.itilImpact.${value}`),
  }));
}

function buildItilUrgencyOptions(t: TFunction): SelectOption[] {
  return ['1', '2', '3', '4', '5'].map((value) => ({
    value,
    label: t(`editor.execution.itilUrgency.${value}`),
  }));
}

export default function ServiceRequestDefinitionEditorPage() {
  const { t } = useTranslation('msp/service-requests');
  const { t: tCommon } = useTranslation('common');
  const { formatDate, locale } = useFormatters();
  const router = useRouter();
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const params = useParams();
  const searchParams = useSearchParams();
  const definitionId = String(params?.definitionId ?? '');
  const requestedSubmissionId = searchParams?.get('submissionId') || null;
  const itilImpactOptions = useMemo(() => buildItilImpactOptions(t), [t]);
  const itilUrgencyOptions = useMemo(() => buildItilUrgencyOptions(t), [t]);
  const [data, setData] = useState<EditorData | null>(null);
  const [loading, setLoading] = useState(true);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [isPublishing, setIsPublishing] = useState(false);
  const [mappingRefreshKey, setMappingRefreshKey] = useState(0);
  // The questions are authored in the builder; the read-back list opens on request.
  const [isFormSummaryCollapsed, setIsFormSummaryCollapsed] = useState(true);
  const [linkedServiceQuery, setLinkedServiceQuery] = useState('');
  const [linkedServiceResults, setLinkedServiceResults] = useState<
    Array<{ service_id: string; service_name: string; description: string | null }>
  >([]);
  const [submissions, setSubmissions] = useState<DefinitionSubmissionRow[]>([]);
  const [selectedSubmissionId, setSelectedSubmissionId] = useState<string | null>(requestedSubmissionId);
  const [selectedSubmissionDetail, setSelectedSubmissionDetail] = useState<DefinitionSubmissionDetail | null>(null);
  const scrolledSubmissionRef = useRef<string | null>(null);
  // The submission whose lifecycle mutation is in flight, so only its own buttons go quiet.
  const [submissionActionId, setSubmissionActionId] = useState<string | null>(null);
  const [submissionPendingDelete, setSubmissionPendingDelete] = useState<DefinitionSubmissionRow | null>(null);
  const [workflowIdInput, setWorkflowIdInput] = useState('');
  const [workflowInputMappingText, setWorkflowInputMappingText] = useState('{}');
  const [basicsInput, setBasicsInput] = useState({
    name: '',
    description: '',
    icon: '',
    categoryId: '',
    sortOrder: 0,
  });
  const [formBehaviorProviderInput, setFormBehaviorProviderInput] = useState('basic');
  // Unsaved edits to the Advanced (JSON) panel; null shows the saved config. Saved only by
  // the panel's own button (never by "Save all"), so it cannot overwrite "Show when…" edits.
  const [formBehaviorConfigDraft, setFormBehaviorConfigDraft] = useState<string | null>(null);
  const savedFormBehaviorConfigText = JSON.stringify(
    data?.execution.formBehaviorConfig ?? {},
    null,
    2
  );
  // A draft is based on the saved config it was typed over; once that changes (a
  // "Show when…" save, or another reload), drop the draft rather than save stale rules.
  useEffect(() => {
    setFormBehaviorConfigDraft(null);
  }, [savedFormBehaviorConfigText]);
  const [visibilityProviderInput, setVisibilityProviderInput] = useState(
    'all-authenticated-client-users'
  );
  const [audienceDraft, setAudienceDraft] = useState<ServiceRequestAudienceValue>({ join: 'and', clauses: [] });
  const [ticketRoutingConfigInput, setTicketRoutingConfigInput] = useState({
    boardId: '',
    statusId: '',
    priorityId: '',
    categoryId: '',
    subcategoryId: '',
    assignedToUserId: '',
    itilImpact: '',
    itilUrgency: '',
    titleTemplate: '',
    descriptionPrefix: '',
  });
  const [ticketRoutingBoards, setTicketRoutingBoards] = useState<IBoard[]>([]);
  const [ticketRoutingPriorities, setTicketRoutingPriorities] = useState<IPriority[]>([]);
  const [ticketRoutingUsers, setTicketRoutingUsers] = useState<IUser[]>([]);
  const [ticketRoutingStatuses, setTicketRoutingStatuses] = useState<ITicketStatus[]>([]);
  const [ticketRoutingCategories, setTicketRoutingCategories] = useState<ITicketCategory[]>([]);
  const [ticketRoutingBoardConfig, setTicketRoutingBoardConfig] = useState<TicketRoutingBoardConfig | null>(null);
  const [ticketRoutingBoardFilterState, setTicketRoutingBoardFilterState] = useState<'active' | 'inactive' | 'all'>('active');
  const [ticketRoutingSelectedCategories, setTicketRoutingSelectedCategories] = useState<string[]>([]);
  const [ticketRoutingLoading, setTicketRoutingLoading] = useState(false);
  const { openDrawer, replaceDrawer } = useDrawer();

  const isWorkflowBackedExecution = data?.execution.showWorkflowExecutionConfigPanel === true;
  const isTicketOnlyExecution = data?.execution.executionProvider === 'ticket-only';
  const isStoreOnlyExecution = data?.execution.executionProvider === 'store-only';
  const hasLivePublishedVersion = Boolean(data?.publish.publishedVersionNumber);
  const draftLifecycleLabel = getServiceRequestDraftLifecycleLabel(
    data?.lifecycleState,
    hasLivePublishedVersion
  );
  const calculatedItilPriority = useMemo(() => {
    const impact = Number.parseInt(ticketRoutingConfigInput.itilImpact, 10);
    const urgency = Number.parseInt(ticketRoutingConfigInput.itilUrgency, 10);
    if (!Number.isInteger(impact) || !Number.isInteger(urgency)) {
      return null;
    }

    try {
      return calculateItilPriority(impact, urgency);
    } catch {
      return null;
    }
  }, [ticketRoutingConfigInput.itilImpact, ticketRoutingConfigInput.itilUrgency]);
  const ticketStatusOptions = useMemo<SelectOption[]>(
    () =>
      ticketRoutingStatuses.map((status) => ({
        value: status.status_id,
        label: status.name,
      })),
    [ticketRoutingStatuses]
  );
  const basicsCategoryOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: t('editor.basics.uncategorized') },
      ...data?.basics.availableCategories.map((category) => ({
        value: category.categoryId,
        label: category.categoryName,
      })) ?? [],
    ],
    [data?.basics.availableCategories, t]
  );
  // R3/F096: the editor offers the priorities of the selected board's family, for both kinds. The
  // list it had offered every ticket priority, so a definition on a board with the tenant's own
  // priorities could be configured with an ITIL one the server then replaced.
  const ticketPriorityOptions = useMemo(
    () =>
      filterPrioritiesForBoard(ticketRoutingPriorities, ticketRoutingBoardConfig?.priority_type).map((priority) => ({
        value: priority.priority_id,
        label: priority.priority_name,
        color: priority.color ?? undefined,
        is_from_itil_standard: priority.is_from_itil_standard ?? undefined,
        itil_priority_level: priority.itil_priority_level ?? undefined,
      })),
    [ticketRoutingPriorities, ticketRoutingBoardConfig?.priority_type]
  );

  const openTicketDrawer = async (ticketId: string | null) => {
    if (!ticketId) {
      return;
    }

    openDrawer(
      <div className="text-sm text-[rgb(var(--color-text-600))]">{t('editor.submissions.loadingTicket')}</div>,
      undefined,
      undefined,
      '900px'
    );

    try {
      const [ticketData, surveySummary] = await Promise.all([
        getConsolidatedTicketData(ticketId),
        getSurveyTicketSummary(ticketId).catch((error) => {
          console.error('[ServiceRequestDefinitionEditorPage] Failed to load survey summary', error);
          return null;
        }),
      ]);

      replaceDrawer(
        <div className="bg-[rgb(var(--color-app-ground))]">
          <MspTicketDetailsContainerClient
            ticketData={ticketData as any}
            surveySummary={surveySummary ?? null}
          />
        </div>,
        undefined,
        '900px'
      );
    } catch (error) {
      console.error('[ServiceRequestDefinitionEditorPage] Failed to load ticket drawer', error);
      replaceDrawer(
        <div className="text-sm text-[rgb(var(--color-destructive))]">
          {error instanceof Error ? error.message : t('editor.submissions.ticketLoadError')}
        </div>,
        undefined,
        '900px'
      );
    }
  };

  const loadTicketRoutingReferenceData = async (boardId?: string) => {
    const referenceData = await getServiceRequestTicketRoutingReferenceDataAction();
    setTicketRoutingBoards(referenceData.boards as IBoard[]);
    setTicketRoutingPriorities(referenceData.priorities as IPriority[]);
    setTicketRoutingUsers(referenceData.users as IUser[]);

    const nextBoardId = boardId?.trim() ?? '';
    if (nextBoardId.length === 0) {
      setTicketRoutingStatuses([]);
      setTicketRoutingCategories([]);
      setTicketRoutingBoardConfig(null);
      return;
    }

    setTicketRoutingLoading(true);
    try {
      const boardData = await getServiceRequestTicketRoutingBoardDataAction(nextBoardId);
      if (isReturnedActionError(boardData)) {
        toast.error(getErrorMessage(boardData));
        setTicketRoutingStatuses([]);
        setTicketRoutingCategories([]);
        setTicketRoutingBoardConfig(null);
        return;
      }
      setTicketRoutingStatuses(boardData.statuses as ITicketStatus[]);
      setTicketRoutingCategories(boardData.categories as ITicketCategory[]);
      setTicketRoutingBoardConfig(
        (boardData.boardConfig as TicketRoutingBoardConfig | null) ?? null
      );
    } finally {
      setTicketRoutingLoading(false);
    }
  };

  const reloadDefinitionEditorState = async (
    targetDefinitionId: string,
    includeSubmissionDetail: boolean = false
  ) => {
    const refreshed = await getServiceRequestDefinitionEditorDataAction(targetDefinitionId);
    setData(refreshed as EditorData | null);
    const validation = await validateServiceRequestDefinitionForPublishAction(targetDefinitionId);
    setValidationErrors(validation.errors ?? []);

    if (refreshed) {
      const definitionSubmissions = await listServiceRequestDefinitionSubmissionsAction(targetDefinitionId);
      setSubmissions(definitionSubmissions as DefinitionSubmissionRow[]);

      if (includeSubmissionDetail && selectedSubmissionId) {
        const detail = await getServiceRequestDefinitionSubmissionDetailAction(
          targetDefinitionId,
          selectedSubmissionId
        );
        setSelectedSubmissionDetail(detail as DefinitionSubmissionDetail | null);
      }
    }
  };

  const refreshSubmissionsList = async () => {
    const definitionSubmissions = await listServiceRequestDefinitionSubmissionsAction(definitionId);
    setSubmissions(definitionSubmissions as DefinitionSubmissionRow[]);
  };

  const handleCancelSubmission = async (submissionId: string) => {
    setSubmissionActionId(submissionId);
    try {
      await cancelServiceRequestDefinitionSubmissionAction(definitionId, submissionId);
      toast.success(t('messages.success.submissionCancelled'));
      await refreshSubmissionsList();
      if (selectedSubmissionId === submissionId) {
        const detail = await getServiceRequestDefinitionSubmissionDetailAction(
          definitionId,
          submissionId
        );
        setSelectedSubmissionDetail(detail as DefinitionSubmissionDetail | null);
      }
    } catch (error) {
      console.error('Failed to cancel service request submission', error);
      toast.error(t('messages.error.submissionCancelFailed'));
    } finally {
      setSubmissionActionId(null);
    }
  };

  const handleDeleteSubmission = async (submissionId: string) => {
    setSubmissionActionId(submissionId);
    try {
      const result = await deleteServiceRequestDefinitionSubmissionAction(definitionId, submissionId);
      if (!result.deleted) {
        // The provider that executed it refuses to lose the row, or it is already gone.
        toast.error(
          translateSubmissionDeleteBlocked(result, t) ?? t('messages.error.submissionDeleteFailed')
        );
        setSubmissionPendingDelete(null);
        await refreshSubmissionsList();
        return;
      }
      toast.success(t('messages.success.submissionDeleted'));
      setSubmissionPendingDelete(null);
      // The detail panel describes a row that no longer exists; drop it before reloading.
      if (selectedSubmissionId === submissionId) {
        setSelectedSubmissionDetail(null);
        setSelectedSubmissionId(null);
      }
      await refreshSubmissionsList();
    } catch (error) {
      console.error('Failed to delete service request submission', error);
      toast.error(t('messages.error.submissionDeleteFailed'));
    } finally {
      setSubmissionActionId(null);
    }
  };

  useEffect(() => {
    if (requestedSubmissionId) {
      setSelectedSubmissionId(requestedSubmissionId);
    }
  }, [requestedSubmissionId]);

  useEffect(() => {
    if (
      loading ||
      !requestedSubmissionId ||
      selectedSubmissionDetail?.submission_id !== requestedSubmissionId ||
      scrolledSubmissionRef.current === requestedSubmissionId
    ) {
      return;
    }
    const submissionsSection = document.getElementById('service-request-editor-submissions');
    if (!submissionsSection) {
      return;
    }
    scrolledSubmissionRef.current = requestedSubmissionId;
    submissionsSection.scrollIntoView?.({
      behavior: 'smooth',
      block: 'start',
    });
  }, [loading, requestedSubmissionId, selectedSubmissionDetail]);

  useEffect(() => {
    const load = async () => {
      try {
        const result = await getServiceRequestDefinitionEditorDataAction(definitionId);
        setData(result as EditorData | null);
        if (result) {
          const definitionSubmissions = await listServiceRequestDefinitionSubmissionsAction(definitionId);
          setSubmissions(definitionSubmissions as DefinitionSubmissionRow[]);
          if (selectedSubmissionId) {
            try {
              const detail = await getServiceRequestDefinitionSubmissionDetailAction(
                definitionId,
                selectedSubmissionId
              );
              setSelectedSubmissionDetail(detail as DefinitionSubmissionDetail | null);
            } catch {
              setSelectedSubmissionDetail(null);
            }
          }
          const validation = await validateServiceRequestDefinitionForPublishAction(definitionId);
          setValidationErrors(validation.errors ?? []);
        } else {
          setValidationErrors([]);
          setSubmissions([]);
          setSelectedSubmissionDetail(null);
        }
      } finally {
        setLoading(false);
      }
    };

    if (definitionId) {
      load();
    }
  }, [definitionId, selectedSubmissionId]);

  useEffect(() => {
    if (!data) {
      return;
    }

    setBasicsInput({
      name: data.basics.name ?? '',
      description: data.basics.description ?? '',
      icon: data.basics.icon ?? '',
      categoryId: data.basics.categoryId ?? '',
      sortOrder: data.basics.sortOrder ?? 0,
    });
  }, [data]);

  useEffect(() => {
    if (!data) {
      return;
    }

    const executionConfig = data.execution.executionConfig ?? {};
    const workflowId =
      typeof executionConfig.workflowId === 'string' ? executionConfig.workflowId : '';
    const inputMapping =
      executionConfig.inputMapping &&
      typeof executionConfig.inputMapping === 'object' &&
      !Array.isArray(executionConfig.inputMapping)
        ? executionConfig.inputMapping
        : {};

    setWorkflowIdInput(workflowId);
    setWorkflowInputMappingText(JSON.stringify(inputMapping, null, 2));
  }, [data]);

  useEffect(() => {
    if (!data) {
      return;
    }

    const config = data.execution.executionConfig ?? {};
    const resolveConfigString = (key: string): string =>
      typeof config[key] === 'string' ? (config[key] as string) : '';
    const resolveConfigNumberString = (key: string): string => {
      const value = config[key];
      return typeof value === 'number' ? String(value) : resolveConfigString(key);
    };

    setTicketRoutingConfigInput({
      boardId: resolveConfigString('boardId'),
      statusId: resolveConfigString('statusId'),
      priorityId: resolveConfigString('priorityId'),
      categoryId: resolveConfigString('categoryId'),
      subcategoryId: resolveConfigString('subcategoryId'),
      assignedToUserId: resolveConfigString('assignedToUserId'),
      itilImpact: resolveConfigNumberString('itilImpact'),
      itilUrgency: resolveConfigNumberString('itilUrgency'),
      // A legacy titleFieldKey loads as `{{key}}`; saving writes it as the template.
      titleTemplate: resolveTicketSubjectTemplate(config),
      descriptionPrefix: resolveConfigString('descriptionPrefix'),
    });
    setTicketRoutingSelectedCategories(
      deriveSelectedRoutingCategories({
        categoryId: resolveConfigString('categoryId'),
        subcategoryId: resolveConfigString('subcategoryId'),
      })
    );
    void loadTicketRoutingReferenceData(resolveConfigString('boardId'));
  }, [data]);

  useEffect(() => {
    if (!data) {
      return;
    }

    setFormBehaviorProviderInput(data.execution.formBehaviorProvider);
    setVisibilityProviderInput(data.execution.visibilityProvider);
    setAudienceDraft(data.execution.audience);
  }, [data]);

  const handleTicketRoutingBoardChange = async (nextBoardId: string) => {
    setTicketRoutingConfigInput((previous) => ({
      ...previous,
      boardId: nextBoardId,
      statusId: '',
      categoryId: '',
      subcategoryId: '',
      priorityId: '',
      itilImpact: '',
      itilUrgency: '',
      assignedToUserId: previous.assignedToUserId,
    }));
    setTicketRoutingSelectedCategories([]);

    if (!nextBoardId) {
      setTicketRoutingStatuses([]);
      setTicketRoutingCategories([]);
      setTicketRoutingBoardConfig(null);
      return;
    }

    setTicketRoutingLoading(true);
    try {
      const boardData = await getServiceRequestTicketRoutingBoardDataAction(nextBoardId);
      if (isReturnedActionError(boardData)) {
        toast.error(getErrorMessage(boardData));
        setTicketRoutingStatuses([]);
        setTicketRoutingCategories([]);
        setTicketRoutingBoardConfig(null);
        return;
      }
      const nextStatuses = boardData.statuses as ITicketStatus[];
      const nextBoardConfig = (boardData.boardConfig as TicketRoutingBoardConfig | null) ?? null;
      setTicketRoutingStatuses(nextStatuses);
      setTicketRoutingCategories(boardData.categories as ITicketCategory[]);
      setTicketRoutingBoardConfig(nextBoardConfig);

      const defaultStatusId = getDefaultStatus(nextStatuses)?.status_id ?? '';
      const defaultPriorityId = getDefaultPriorityId(
        ticketRoutingPriorities,
        nextBoardConfig?.priority_type
      );
      const boardDefaultAssignee =
        ticketRoutingBoards.find((board) => board.board_id === nextBoardId)?.default_assigned_to ?? '';

      setTicketRoutingConfigInput((previous) => ({
        ...previous,
        boardId: nextBoardId,
        statusId: defaultStatusId,
        priorityId: defaultPriorityId,
        assignedToUserId: previous.assignedToUserId || boardDefaultAssignee || '',
        itilImpact: nextBoardConfig?.priority_type === 'itil' ? '3' : '',
        itilUrgency: nextBoardConfig?.priority_type === 'itil' ? '3' : '',
      }));
    } finally {
      setTicketRoutingLoading(false);
    }
  };

  const templateFields = getServiceRequestTemplateFields(data?.form.schema);
  const templateTokenOptions = templateFields.map((field) => ({
    token: field.key,
    label: field.label,
    secondary: field.key,
  }));
  const unknownSubjectTokens = findUnknownServiceRequestTemplateTokens(
    ticketRoutingConfigInput.titleTemplate,
    data?.form.schema
  );
  const unknownDescriptionTokens = findUnknownServiceRequestTemplateTokens(
    ticketRoutingConfigInput.descriptionPrefix,
    data?.form.schema
  );
  const hasUnknownTemplateTokens = unknownSubjectTokens.length > 0 || unknownDescriptionTokens.length > 0;
  const formatUnknownTokens = (tokens: string[]) =>
    tokens.length > 0
      ? t('editor.execution.ticketRouting.unknownFields', { fields: tokens.map((token) => `{{${token}}}`).join(', ') })
      : undefined;

  const saveTicketRoutingConfig = async () => {
    if (!data) {
      return;
    }

    if (hasUnknownTemplateTokens) {
      toast.error(t('editor.execution.ticketRouting.unknownFieldsBlocked'));
      return;
    }

    const selectedCategoryId = ticketRoutingSelectedCategories[0] ?? '';
    const selectedCategory = ticketRoutingCategories.find(
      (category) => category.category_id === selectedCategoryId
    );

    const nextExecutionConfig = buildTicketRoutingExecutionConfig({
      existingExecutionConfig: data.execution.executionConfig,
      ticketRoutingConfigInput,
      selectedCategory,
      boardPriorityType: ticketRoutingBoardConfig?.priority_type ?? null,
    });

    await updateServiceRequestExecutionConfigAction(data.definitionId, nextExecutionConfig);
    await reloadDefinitionEditorState(data.definitionId);
    toast.success(t('messages.success.ticketRoutingUpdated'));
  };

  const handleSaveAll = async () => {
    if (!data) {
      return;
    }

    const failures: string[] = [];

    try {
      await updateServiceRequestBasicsAction(data.definitionId, {
        name: basicsInput.name,
        description:
          basicsInput.description.trim().length > 0 ? basicsInput.description : null,
        icon: basicsInput.icon.trim().length > 0 ? basicsInput.icon : null,
        categoryId:
          basicsInput.categoryId.trim().length > 0 ? basicsInput.categoryId : null,
        sortOrder: basicsInput.sortOrder,
      });
    } catch (error) {
      console.error('Save all: basics failed', error);
      failures.push(t('editor.basics.title'));
    }

    if (isTicketOnlyExecution) {
      try {
        if (hasUnknownTemplateTokens) {
          throw new Error(t('editor.execution.ticketRouting.unknownFieldsBlocked'));
        }
        const selectedCategoryId = ticketRoutingSelectedCategories[0] ?? '';
        const selectedCategory = ticketRoutingCategories.find(
          (category) => category.category_id === selectedCategoryId
        );
        const nextExecutionConfig = buildTicketRoutingExecutionConfig({
          existingExecutionConfig: data.execution.executionConfig,
          ticketRoutingConfigInput,
          selectedCategory,
          boardPriorityType: ticketRoutingBoardConfig?.priority_type ?? null,
        });
        await updateServiceRequestExecutionConfigAction(data.definitionId, nextExecutionConfig);
      } catch (error) {
        console.error('Save all: ticket routing failed', error);
        failures.push(t('editor.execution.ticketRouting.title'));
      }
    }

    if (isWorkflowBackedExecution) {
      try {
        const parsedInputMapping = workflowInputMappingText.trim()
          ? JSON.parse(workflowInputMappingText)
          : {};
        if (
          !parsedInputMapping ||
          typeof parsedInputMapping !== 'object' ||
          Array.isArray(parsedInputMapping)
        ) {
          throw new Error('Workflow input mapping must be an object');
        }
        await updateServiceRequestExecutionConfigAction(data.definitionId, {
          ...data.execution.executionConfig,
          workflowId: workflowIdInput.trim(),
          inputMapping: parsedInputMapping as Record<string, string>,
        });
      } catch (error) {
        console.error('Save all: workflow config failed', error);
        failures.push(t('editor.execution.workflow.title'));
      }
    }

    try {
      const result = await updateServiceRequestAudienceAction(data.definitionId, audienceDraft);
      if (result && 'success' in result && result.success === false) {
        throw new Error(result.message);
      }
    } catch (error) {
      console.error('Save all: audience failed', error);
      failures.push(t('editor.execution.visibility.audience.title'));
    }

    await reloadDefinitionEditorState(data.definitionId);

    if (failures.length > 0) {
      toast.error(
        t('messages.error.saveAllPartial', {
          sections: failures.join(', '),
          defaultValue: `Some sections couldn't be saved: ${failures.join(', ')}`,
        })
      );
    } else {
      toast.success(t('messages.success.draftSaved'));
    }
  };

  if (loading) {
    return <div className="text-sm text-[rgb(var(--color-text-600))]">{t('editor.loading')}</div>;
  }

  if (!data) {
    return <div className="text-sm text-[rgb(var(--color-destructive))]">{t('editor.notFound')}</div>;
  }

  return (
    <RecordPage>
      <RecordHeading
        back={<BackNav href="/msp/service-requests" backTo="serviceRequests" />}
        title={data.basics.name}
        badges={<Badge variant="secondary">{t('editor.currentState', { state: draftLifecycleLabel })}</Badge>}
        actions={
          <>
            <Button
              id="service-request-editor-delete"
              variant="outline"
              className="text-[rgb(var(--color-destructive))]"
              onClick={() => setIsDeleteDialogOpen(true)}
            >
              <Trash2 className="h-4 w-4" />
              {t('editor.delete')}
            </Button>
            <Button
              id="service-request-editor-save-draft"
              variant="outline"
              onClick={async () => {
                if (data.lifecycleState === 'published') {
                  try {
                    await saveServiceRequestDefinitionDraftAction(data.definitionId);
                    toast.success(t('messages.success.draftSaved'));
                  } catch (error) {
                    console.error('Failed to create draft', error);
                    toast.error(t('messages.error.saveDraftFailed'));
                  }
                  return;
                }
                try {
                  await handleSaveAll();
                } catch (error) {
                  console.error('Failed to save draft', error);
                  toast.error(t('messages.error.saveDraftFailed'));
                }
              }}
            >
              {data.lifecycleState === 'published' ? t('editor.createDraft') : t('editor.saveDraft')}
            </Button>
            <Button
              id="service-request-editor-publish"
              disabled={isPublishing}
              onClick={async () => {
                console.log('[publish] clicked', { definitionId: data.definitionId });
                setIsPublishing(true);
                try {
                  const preCheck = await validateServiceRequestDefinitionForPublishAction(data.definitionId);
                  const preCheckErrors = preCheck.errors ?? [];
                  console.log('[publish] pre-check result', preCheck);
                  setValidationErrors(preCheckErrors);
                  if (preCheckErrors.length > 0) {
                    toast.error(
                      t('messages.error.publishBlockedByValidation', { count: preCheckErrors.length })
                    );
                    return;
                  }

                  const published = await publishServiceRequestDefinitionAction(data.definitionId);
                  console.log('[publish] server action returned', published);
                  toast.success(t('messages.success.definitionPublished'), { duration: 4000 });
                  await reloadDefinitionEditorState(data.definitionId, true);
                } catch (error) {
                  console.error('[publish] failed', error);
                  const rawMessage = error instanceof Error ? error.message : '';
                  const friendlyMessage = rawMessage.startsWith('Publish validation failed:')
                    ? t('messages.error.publishBlockedByValidation', { count: validationErrors.length || 1 })
                    : rawMessage || t('messages.error.publishFailed');
                  toast.error(friendlyMessage, { duration: 5000 });
                } finally {
                  setIsPublishing(false);
                }
              }}
            >
              {isPublishing ? t('editor.publishing') : t('editor.publish')}
            </Button>
          </>
        }
      />
      <div className="space-y-block">
        <div className="grid gap-field lg:grid-cols-3">
          <div className="space-y-block lg:col-span-2">

        <Card id="service-request-editor-basics" className="p-card space-y-field">
          <h2 className="text-lg font-semibold">{t('editor.basics.title')}</h2>
          <div className="grid grid-cols-1 gap-field md:grid-cols-2">
            <Input
              id="service-request-basics-name"
              label={t('editor.basics.name')}
              containerClassName="mb-0"
              value={basicsInput.name}
              onChange={(event) =>
                setBasicsInput((previous) => ({
                  ...previous,
                  name: event.target.value,
                }))
              }
            />
            <div className="grid gap-fact text-sm md:col-span-2">
              <span className="font-medium">{t('editor.basics.icon')}</span>
              <ServiceRequestIconPicker
                selectedIcon={basicsInput.icon}
                onChange={(icon) =>
                  setBasicsInput((previous) => ({
                    ...previous,
                    icon,
                  }))
                }
              />
              <span
                id="service-request-basics-icon"
                className="text-xs text-[rgb(var(--color-text-600))]"
              >
                {t('editor.basics.iconSelected', { label: getSelectedIconLabel(basicsInput.icon, t) })}
              </span>
            </div>
            <div className="md:col-span-2">
              <TextArea
                id="service-request-basics-description"
                label={t('editor.basics.description')}
                wrapperClassName="mb-0"
                minLines="few"
                value={basicsInput.description}
                onChange={(event) =>
                  setBasicsInput((previous) => ({
                    ...previous,
                    description: event.target.value,
                  }))
                }
              />
            </div>
            <CustomSelect
              id="service-request-basics-category"
              label={t('editor.basics.category')}
              value={basicsInput.categoryId}
              options={basicsCategoryOptions}
              onValueChange={(value) =>
                setBasicsInput((previous) => ({
                  ...previous,
                  categoryId: value,
                }))
              }
            />
            <NumericInput
              id="service-request-basics-sort-order"
              label={t('editor.basics.sortOrder')}
              containerClassName="mb-0"
              maxDecimals={0}
              value={basicsInput.sortOrder}
              onChange={(sortOrder) => setBasicsInput((previous) => ({ ...previous, sortOrder: sortOrder ?? 0 }))}
            />
          </div>
          <div>
            <Button
              id="service-request-basics-save"
              onClick={async () => {
                try {
                  await updateServiceRequestBasicsAction(data.definitionId, {
                    name: basicsInput.name,
                    description:
                      basicsInput.description.trim().length > 0
                        ? basicsInput.description.trim()
                        : null,
                    icon: basicsInput.icon.trim().length > 0 ? basicsInput.icon.trim() : null,
                    categoryId:
                      basicsInput.categoryId.trim().length > 0
                        ? basicsInput.categoryId
                        : null,
                    sortOrder: basicsInput.sortOrder,
                  });
                  await reloadDefinitionEditorState(data.definitionId);
                  toast.success(t('messages.success.basicsUpdated'));
                } catch (error) {
                  console.error('Failed to update basics', error);
                  toast.error(t('messages.error.basicsUpdateFailed'));
                }
              }}
            >
              {t('editor.basics.save')}
            </Button>
          </div>
        </Card>

        <Card id="service-request-editor-linkage" className="p-card space-y-block">
          <h2 className="text-lg font-semibold">{t('editor.linkage.title')}</h2>
          <FieldRow label={t('editor.linkage.linkedService')} value={data.linkage.linkedServiceName ?? data.linkage.linkedServiceId ?? '-'} />
          <div className="flex gap-toolbar">
            <input
              id="service-request-linked-service-search"
              className="border rounded px-control-x h-control text-sm flex-1"
              placeholder={t('editor.linkage.searchPlaceholder')}
              value={linkedServiceQuery}
              onChange={(event) => setLinkedServiceQuery(event.target.value)}
            />
            <Button
              id="service-request-linked-service-search-button"
              variant="outline"
              onClick={async () => {
                const results = await searchLinkedServicesForDefinitionAction(linkedServiceQuery);
                setLinkedServiceResults(results);
              }}
            >
              {t('editor.linkage.search')}
            </Button>
            <Button
              id="service-request-linked-service-clear"
              variant="outline"
              onClick={async () => {
                await setLinkedServiceForDefinitionAction(data.definitionId, null);
                await reloadDefinitionEditorState(data.definitionId);
                toast.success(t('messages.success.linkedServiceCleared'));
              }}
            >
              {t('editor.linkage.clear')}
            </Button>
          </div>
          {linkedServiceResults.length > 0 && (
            <ul className="space-y-board-card text-sm">
              {linkedServiceResults.map((result) => (
                <li
                  key={result.service_id}
                  className="flex items-center justify-between border rounded p-inset"
                >
                  <div>
                    <div className="font-medium">{result.service_name}</div>
                    <div className="text-xs text-[rgb(var(--color-text-600))]">
                      {result.description ?? t('editor.linkage.noDescription')}
                    </div>
                  </div>
                  <Button
                    id={`service-request-linked-service-select-${result.service_id}`}
                    variant="outline"
                    onClick={async () => {
                      await setLinkedServiceForDefinitionAction(data.definitionId, result.service_id);
                      await reloadDefinitionEditorState(data.definitionId);
                      toast.success(t('messages.success.linkedService', { name: result.service_name }));
                    }}
                  >
                    {t('editor.linkage.select')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card id="service-request-editor-form" className="p-card space-y-block">
          <div className="flex items-start justify-between gap-toolbar">
            <div className="flex min-w-0 items-start gap-toolbar">
              <CollapseToggleButton
                id="service-request-editor-form-toggle"
                isCollapsed={isFormSummaryCollapsed}
                collapsedLabel={t('editor.form.showFields')}
                expandedLabel={t('editor.form.hideFields')}
                tone="ghost"
                className="mt-title"
                aria-expanded={!isFormSummaryCollapsed}
                aria-controls="service-request-editor-form-summary"
                onClick={() => setIsFormSummaryCollapsed((previous) => !previous)}
              />
              <div className="min-w-0">
                <h2 className="text-lg font-semibold">{t('editor.form.title')}</h2>
                <p className="text-sm text-[rgb(var(--color-text-600))]">
                  {t('editor.form.summary', {
                    questions: getSchemaFields(data.form.schema).filter(
                      (field) => getFieldElementKind(field.type) === 'input'
                    ).length,
                    required: getSchemaFields(data.form.schema).filter(
                      (field) => getFieldElementKind(field.type) === 'input' && field.required
                    ).length,
                  })}
                </p>
              </div>
            </div>
            <Link
              id="service-request-editor-open-form-builder"
              href={`/msp/service-requests/${data.definitionId}/form-builder`}
              className="inline-flex shrink-0 items-center gap-toolbar rounded-md bg-[rgb(var(--color-primary-500))] px-inset-x py-list-row text-sm font-medium text-white hover:bg-[rgb(var(--color-primary-600))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-400))]"
            >
              <PencilRuler className="h-4 w-4" />
              {t('editor.form.openBuilder')}
            </Link>
          </div>
          {/* The questions themselves are authored in the builder, so the list here is a
              read-back the author opens when they want it, not the page's main body. */}
          {isFormSummaryCollapsed ? null : getSchemaFields(data.form.schema).length === 0 ? (
            <p className="rounded border border-dashed border-[rgb(var(--color-border-200))] p-tile text-sm text-[rgb(var(--color-text-600))]">
              {t('editor.form.noFields')}
            </p>
          ) : (
            <ul id="service-request-editor-form-summary" className="space-y-fact">
              {getSchemaFields(data.form.schema).map((field, index) => (
                <li
                  key={`${field.key ?? index}-${index}`}
                  className="flex items-center gap-toolbar rounded border border-[rgb(var(--color-border-200))] px-inset-x py-list-row text-sm"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {field.type === 'divider' ? t('editor.form.types.divider') : field.label || field.key}
                  </span>
                  <span className="shrink-0 text-xs text-[rgb(var(--color-text-600))]">
                    {t(`editor.form.types.${field.type}`, { defaultValue: field.type })}
                  </span>
                  {field.required ? (
                    <span className="shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                      {t('editor.form.requiredChip')}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card id="service-request-editor-execution" className="p-card space-y-field">
          <h2 className="text-lg font-semibold">{t('editor.execution.title')}</h2>
          <div className="grid grid-cols-1 gap-field md:grid-cols-3">
            <CustomSelect
              id="service-request-execution-provider-select"
              label={t('editor.execution.executionProvider')}
              value={data.execution.executionProvider}
              options={data.execution.availableExecutionProviders.map((provider) => ({
                value: provider.key,
                label: t('editor.execution.providerDisplay', {
                  displayName: provider.displayName,
                  executionMode: provider.executionMode,
                }),
              }))}
              onValueChange={async (value) => {
                try {
                  await updateServiceRequestExecutionProviderAction(data.definitionId, value);
                  await reloadDefinitionEditorState(data.definitionId);
                  toast.success(t('messages.success.executionProviderUpdated'));
                } catch (error) {
                  console.error('Failed to update execution provider', error);
                  toast.error(t('messages.error.executionProviderUpdateFailed'));
                }
              }}
            />
            <CustomSelect
              id="service-request-form-behavior-provider-select"
              label={t('editor.execution.formBehaviorProvider')}
              value={formBehaviorProviderInput}
              options={data.execution.availableFormBehaviorProviders.map((provider) => ({
                value: provider.key,
                label: provider.displayName,
              }))}
              onValueChange={async (value) => {
                try {
                  setFormBehaviorProviderInput(value);
                  await updateServiceRequestFormBehaviorProviderAction(data.definitionId, value);
                  await reloadDefinitionEditorState(data.definitionId);
                  toast.success(t('messages.success.formBehaviorProviderUpdated'));
                } catch (error) {
                  console.error('Failed to update form behavior provider', error);
                  toast.error(t('messages.error.formBehaviorProviderUpdateFailed'));
                }
              }}
            />
            <CustomSelect
              id="service-request-visibility-provider-select"
              label={t('editor.execution.visibilityProvider')}
              value={visibilityProviderInput}
              options={data.execution.availableVisibilityProviders.map((provider) => ({
                value: provider.key,
                label: provider.displayName,
              }))}
              onValueChange={async (value) => {
                try {
                  setVisibilityProviderInput(value);
                  await updateServiceRequestVisibilityProviderAction(data.definitionId, value);
                  await reloadDefinitionEditorState(data.definitionId);
                  toast.success(t('messages.success.visibilityProviderUpdated'));
                } catch (error) {
                  console.error('Failed to update visibility provider', error);
                  toast.error(t('messages.error.visibilityProviderUpdateFailed'));
                }
              }}
            />
          </div>
          {isStoreOnlyExecution && (
            <div
              id="service-request-store-only-explanation"
              className="space-y-title rounded border p-tile bg-[rgb(var(--color-border-100))]"
            >
              <h3 className="text-sm font-semibold">{t('editor.execution.storeOnly.title')}</h3>
              <p className="text-sm text-[rgb(var(--color-text-600))]">
                {t('editor.execution.storeOnly.description')}
              </p>
            </div>
          )}
          {isTicketOnlyExecution && (
            <div className="space-y-field rounded border p-tile bg-[rgb(var(--color-border-100))]">
              <h3 className="text-sm font-semibold">{t('editor.execution.ticketRouting.title')}</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-toolbar">
                <div className="grid gap-label text-sm md:col-span-2">
                  <span className="font-medium">{t('editor.execution.ticketRouting.board')}</span>
                  <BoardPicker
                    id="service-request-ticket-board-id"
                    boards={ticketRoutingBoards}
                    onSelect={(boardId) => void handleTicketRoutingBoardChange(boardId)}
                    selectedBoardId={ticketRoutingConfigInput.boardId || null}
                    filterState={ticketRoutingBoardFilterState}
                    onFilterStateChange={setTicketRoutingBoardFilterState}
                    placeholder={t('editor.execution.ticketRouting.boardPlaceholder')}
                  />
                </div>
                <div className="grid gap-label text-sm">
                  <span className="font-medium">{t('editor.execution.ticketRouting.status')}</span>
                  <CustomSelect
                    id="service-request-ticket-status-id"
                    value={ticketRoutingConfigInput.statusId}
                    onValueChange={(value) =>
                      setTicketRoutingConfigInput((previous) => ({
                        ...previous,
                        statusId: value,
                      }))
                    }
                    options={ticketStatusOptions}
                    placeholder={t('editor.execution.ticketRouting.statusPlaceholder')}
                    disabled={!ticketRoutingConfigInput.boardId || ticketRoutingLoading}
                  />
                </div>
                <div className="grid gap-label text-sm">
                  <span className="font-medium">{t('editor.execution.ticketRouting.assignedUser')}</span>
                  <UserPicker
                    id="service-request-ticket-assigned-user-id"
                    value={ticketRoutingConfigInput.assignedToUserId}
                    onValueChange={(value) =>
                      setTicketRoutingConfigInput((previous) => ({
                        ...previous,
                        assignedToUserId: value,
                      }))
                    }
                    users={ticketRoutingUsers}
                    getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                    placeholder={t('editor.execution.ticketRouting.assignedUserPlaceholder')}
                    userTypeFilter="internal"
                    buttonWidth="full"
                  />
                </div>
                {ticketRoutingConfigInput.boardId && (
                  <div className="grid gap-label text-sm md:col-span-2">
                    <span className="font-medium">{t('editor.execution.ticketRouting.category')}</span>
                    <CategoryPicker
                      id="service-request-ticket-category-id"
                      categories={ticketRoutingCategories}
                      selectedCategories={ticketRoutingSelectedCategories}
                      onSelect={(categoryIds) => {
                        setTicketRoutingSelectedCategories(categoryIds);
                        const selectedCategory = ticketRoutingCategories.find(
                          (category) => category.category_id === categoryIds[0]
                        );
                        setTicketRoutingConfigInput((previous) => ({
                          ...previous,
                          categoryId: selectedCategory?.parent_category ?? selectedCategory?.category_id ?? '',
                          subcategoryId:
                            selectedCategory?.parent_category ? selectedCategory.category_id : '',
                        }));
                      }}
                      placeholder={t('editor.execution.ticketRouting.categoryPlaceholder')}
                      multiSelect={false}
                      allowEmpty={true}
                      showReset={true}
                    />
                  </div>
                )}
                {ticketRoutingBoardConfig?.priority_type === 'custom' && (
                  <div className="grid gap-label text-sm">
                    <span className="font-medium">{t('editor.execution.ticketRouting.priority')}</span>
                    <PrioritySelect
                      id="service-request-ticket-priority-id"
                      value={ticketRoutingConfigInput.priorityId || null}
                      onValueChange={(value) =>
                        setTicketRoutingConfigInput((previous) => ({
                          ...previous,
                          priorityId: value,
                        }))
                      }
                      options={ticketPriorityOptions}
                      placeholder={t('editor.execution.ticketRouting.priorityPlaceholder')}
                      disabled={!ticketRoutingConfigInput.boardId}
                    />
                  </div>
                )}
                {ticketRoutingBoardConfig?.priority_type === 'itil' && (
                  <>
                    <div className="grid gap-label text-sm">
                      <span className="font-medium">{t('editor.execution.ticketRouting.impact')}</span>
                      <CustomSelect
                        id="service-request-ticket-itil-impact"
                        value={ticketRoutingConfigInput.itilImpact}
                        onValueChange={(value) =>
                          setTicketRoutingConfigInput((previous) => ({
                            ...previous,
                            itilImpact: value,
                          }))
                        }
                        options={itilImpactOptions}
                        placeholder={t('editor.execution.ticketRouting.impactPlaceholder')}
                      />
                    </div>
                    <div className="grid gap-label text-sm">
                      <span className="font-medium">{t('editor.execution.ticketRouting.urgency')}</span>
                      <CustomSelect
                        id="service-request-ticket-itil-urgency"
                        value={ticketRoutingConfigInput.itilUrgency}
                        onValueChange={(value) =>
                          setTicketRoutingConfigInput((previous) => ({
                            ...previous,
                            itilUrgency: value,
                          }))
                        }
                        options={itilUrgencyOptions}
                        placeholder={t('editor.execution.ticketRouting.urgencyPlaceholder')}
                      />
                    </div>
                    <div className="grid gap-toolbar text-sm md:col-span-2">
                      <span className="font-medium">{t('editor.execution.ticketRouting.priorityCalculated')}</span>
                      <div className="rounded border p-inset text-sm bg-[rgb(var(--color-border-50))]">
                        {calculatedItilPriority ? (
                          <span>
                            {t('editor.execution.ticketRouting.priorityFormula', {
                              label: ItilLabels.priority[calculatedItilPriority],
                              impact: ticketRoutingConfigInput.itilImpact,
                              urgency: ticketRoutingConfigInput.itilUrgency,
                            })}
                          </span>
                        ) : (
                          <span className="text-[rgb(var(--color-text-600))]">
                            {t('editor.execution.ticketRouting.selectImpactAndUrgency')}
                          </span>
                        )}
                      </div>
                    </div>
                  </>
                )}
                <div className="md:col-span-2">
                  <TemplateTokenInput
                    id="service-request-ticket-subject-template"
                    label={t('editor.execution.ticketRouting.ticketSubject')}
                    value={ticketRoutingConfigInput.titleTemplate}
                    onChange={(titleTemplate) =>
                      setTicketRoutingConfigInput((previous) => ({ ...previous, titleTemplate }))
                    }
                    tokens={templateTokenOptions}
                    insertLabel={t('editor.execution.ticketRouting.insertField')}
                    noTokensHint={t('editor.execution.ticketRouting.noInsertableFields')}
                    helperText={t('editor.execution.ticketRouting.ticketSubjectHelp')}
                    error={formatUnknownTokens(unknownSubjectTokens)}
                  />
                </div>
                <div className="md:col-span-2">
                  <TemplateTokenInput
                    id="service-request-ticket-description-prefix"
                    multiline
                    label={t('editor.execution.ticketRouting.descriptionPrefix')}
                    value={ticketRoutingConfigInput.descriptionPrefix}
                    onChange={(descriptionPrefix) =>
                      setTicketRoutingConfigInput((previous) => ({ ...previous, descriptionPrefix }))
                    }
                    tokens={templateTokenOptions}
                    insertLabel={t('editor.execution.ticketRouting.insertField')}
                    noTokensHint={t('editor.execution.ticketRouting.noInsertableFields')}
                    error={formatUnknownTokens(unknownDescriptionTokens)}
                  />
                </div>
              </div>
              <div>
                <Button
                  id="service-request-ticket-config-save"
                  onClick={() => void saveTicketRoutingConfig()}
                >
                  {t('editor.execution.ticketRouting.save')}
                </Button>
              </div>
            </div>
          )}
          {isWorkflowBackedExecution && (
            <div className="space-y-field rounded border p-tile bg-[rgb(var(--color-border-100))]">
              <h3 className="text-sm font-semibold">{t('editor.execution.workflow.title')}</h3>
              <Input
                id="service-request-workflow-id-input"
                label={t('editor.execution.workflow.workflowId')}
                containerClassName="mb-0"
                placeholder={t('editor.execution.workflow.workflowIdPlaceholder')}
                value={workflowIdInput}
                onChange={(event) => setWorkflowIdInput(event.target.value)}
              />
              <div>
                <TextArea
                  id="service-request-workflow-input-mapping"
                  label={t('editor.execution.workflow.inputMapping')}
                  wrapperClassName="mb-0"
                  minLines="many" className="font-code"
                  value={workflowInputMappingText}
                  onChange={(event) => setWorkflowInputMappingText(event.target.value)}
                />
                <p className="mt-help text-xs text-[rgb(var(--color-text-600))]">
                  {t('editor.execution.workflow.inputMappingExample')}
                </p>
              </div>
              <div>
                <Button
                  id="service-request-workflow-config-save"
                  onClick={async () => {
                    try {
                      const parsedInputMapping = workflowInputMappingText.trim()
                        ? JSON.parse(workflowInputMappingText)
                        : {};
                      if (
                        !parsedInputMapping ||
                        typeof parsedInputMapping !== 'object' ||
                        Array.isArray(parsedInputMapping)
                      ) {
                        toast.error(t('messages.error.workflowMappingNotObject'));
                        return;
                      }

                      const nextExecutionConfig: Record<string, unknown> = {
                        ...data.execution.executionConfig,
                        workflowId: workflowIdInput.trim(),
                        inputMapping: parsedInputMapping as Record<string, string>,
                      };

                      await updateServiceRequestExecutionConfigAction(
                        data.definitionId,
                        nextExecutionConfig
                      );
                      await reloadDefinitionEditorState(data.definitionId);
                      toast.success(t('messages.success.workflowConfigurationUpdated'));
                    } catch (error) {
                      console.error('Failed to update workflow configuration', error);
                      toast.error(t('messages.error.workflowConfigurationInvalid'));
                    }
                  }}
                >
                  {t('editor.execution.workflow.save')}
                </Button>
              </div>
            </div>
          )}
          {data.execution.showAdvancedFormBehaviorConfigPanel && (
            <div className="space-y-block rounded border p-tile bg-[rgb(var(--color-border-100))]">
              <div className="text-sm font-semibold">{t('editor.execution.advanced.title')}</div>
              <AdvancedFormBehaviorHelp />
              <details id="service-request-form-behavior-config-advanced">
                <summary className="cursor-pointer text-sm">
                  {t('editor.form.visibility.advancedJson')}
                </summary>
                <div className="mt-head space-y-fact">
                  <div className="text-xs text-[rgb(var(--color-text-600))]">
                    {t('editor.form.visibility.advancedJsonHelp')}
                  </div>
                  <TextArea
                    id="service-request-form-behavior-config"
                    label={t('editor.execution.advanced.config')}
                    wrapperClassName="mb-0"
                    minLines="many" className="font-code"
                    value={formBehaviorConfigDraft ?? savedFormBehaviorConfigText}
                    onChange={(event) => setFormBehaviorConfigDraft(event.target.value)}
                  />
                  <div>
                    <Button
                      id="service-request-form-behavior-config-save"
                      disabled={formBehaviorConfigDraft === null}
                      onClick={async () => {
                        if (formBehaviorConfigDraft === null) return;
                        let parsed: unknown;
                        try {
                          parsed = formBehaviorConfigDraft.trim() ? JSON.parse(formBehaviorConfigDraft) : {};
                        } catch {
                          toast.error(t('messages.error.formBehaviorInvalid'));
                          return;
                        }
                        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                          toast.error(t('messages.error.formBehaviorNotObject'));
                          return;
                        }
                        try {
                          await updateServiceRequestFormBehaviorConfigAction(
                            data.definitionId,
                            parsed as Record<string, unknown>
                          );
                          setFormBehaviorConfigDraft(null);
                          await reloadDefinitionEditorState(data.definitionId);
                          toast.success(t('messages.success.formBehaviorConfigUpdated'));
                        } catch (error) {
                          console.error('Failed to update form behavior config', error);
                          toast.error(t('messages.error.formBehaviorInvalid'));
                        }
                      }}
                    >
                      {t('editor.execution.advanced.save')}
                    </Button>
                  </div>
                </div>
              </details>
            </div>
          )}
          <div className="space-y-field rounded border p-tile bg-[rgb(var(--color-border-100))]">
            <div className="text-sm font-semibold">{t('editor.execution.visibility.title')}</div>
            <p className="text-xs text-[rgb(var(--color-text-600))]">
              {t('editor.execution.visibility.description')}
            </p>
            <ServiceRequestAudienceEditor
              definitionId={data.definitionId}
              initialAudience={data.execution.audience}
              removedReferences={data.execution.removedAudienceReferences}
              onChange={setAudienceDraft}
              onSaved={() => reloadDefinitionEditorState(data.definitionId)}
            />

          </div>
          <FieldRow label={t('editor.execution.fields.executionProvider')} value={data.execution.executionProvider} />
          <FieldRow label={t('editor.execution.fields.executionConfig')} value={JSON.stringify(data.execution.executionConfig)} />
          <FieldRow label={t('editor.execution.fields.formBehaviorProvider')} value={data.execution.formBehaviorProvider} />
          <FieldRow label={t('editor.execution.fields.visibilityProvider')} value={data.execution.visibilityProvider} />
        </Card>

        <AnswerMappingSection
          definitionId={data.definitionId}
          questions={getSchemaFields(data.form.schema)
            .filter((field) => getFieldElementKind(field.type) === 'input')
            .map((field) => ({
              key: field.key,
              label: field.label || field.key,
            }))}
          t={t}
          formatDate={formatDate}
          onPublished={() => setMappingRefreshKey((key) => key + 1)}
        />

        <Card id="service-request-editor-publish" className="p-card space-y-block">
          <h2 className="text-lg font-semibold">{t('editor.publishSection.title')}</h2>
          <FieldRow label={t('editor.publishSection.currentDraftState')} value={draftLifecycleLabel ?? '-'} />
          <FieldRow
            label={t('editor.publishSection.lastPublishedVersion')}
            value={
              data.publish.publishedVersionNumber
                ? t('editor.publishSection.versionPrefix', { number: data.publish.publishedVersionNumber })
                : t('editor.publishSection.neverPublished')
            }
          />
          <FieldRow
            label={t('editor.publishSection.publishedAt')}
            value={data.publish.publishedAt ? formatDate(new Date(data.publish.publishedAt), { dateStyle: 'medium', timeStyle: 'short' }) : '-'}
          />
          <FieldRow label={t('editor.publishSection.draftUpdatedAt')} value={formatDate(new Date(data.publish.draftUpdatedAt), { dateStyle: 'medium', timeStyle: 'short' })} />
          {validationErrors.length > 0 ? (
            <Alert variant="destructive">
              <AlertTitle>{t('editor.publishSection.validationTitle')}</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-indent">
                  {validationErrors.map((error) => (
                    <li key={error}>{translateValidationError(error, t)}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : (
            <Alert variant="success">
              <AlertDescription>{t('editor.publishSection.validationPassed')}</AlertDescription>
            </Alert>
          )}
        </Card>

        <Card id="service-request-editor-submissions" className="p-card space-y-block">
          <h2 className="text-lg font-semibold">{t('editor.submissions.title')}</h2>
          {submissions.length === 0 ? (
            <div className="text-sm text-[rgb(var(--color-text-600))]">{t('editor.submissions.empty')}</div>
          ) : (
            <div className="space-y-board-card">
              {submissions.map((submission) => (
                <div
                  key={submission.submission_id}
                  className="border rounded p-tile flex items-center justify-between gap-toolbar"
                >
                  <div className="text-sm">
                    <div className="font-medium">{submission.request_name}</div>
                    <div className="text-[rgb(var(--color-text-600))]">
                      {t('editor.submissions.submittedAtStatus', {
                        date: formatDate(new Date(submission.submitted_at), { dateStyle: 'medium', timeStyle: 'short' }),
                        status: submissionStatusLabel(submission.execution_status, t),
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-toolbar">
                    <Button
                      id={`service-request-submission-detail-${submission.submission_id}`}
                      variant="outline"
                      onClick={async () => {
                        const detail = await getServiceRequestDefinitionSubmissionDetailAction(
                          definitionId,
                          submission.submission_id
                        );
                        setSelectedSubmissionId(submission.submission_id);
                        setSelectedSubmissionDetail(detail as DefinitionSubmissionDetail | null);
                      }}
                    >
                      {t('editor.submissions.viewDetail')}
                    </Button>
                    {submission.execution_status !== 'cancelled' && (
                      <Button
                        id={`service-request-submission-cancel-${submission.submission_id}`}
                        variant="outline"
                        disabled={submissionActionId === submission.submission_id}
                        onClick={() => handleCancelSubmission(submission.submission_id)}
                      >
                        {t('editor.submissions.cancel')}
                      </Button>
                    )}
                    <Button
                      id={`service-request-submission-delete-${submission.submission_id}`}
                      variant="destructive"
                      disabled={submissionActionId === submission.submission_id}
                      onClick={() => setSubmissionPendingDelete(submission)}
                    >
                      {t('editor.submissions.delete')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {selectedSubmissionDetail && (
            <div className="rounded border p-tile bg-[rgb(var(--color-border-100))] space-y-head">
              <div className="flex items-center justify-between gap-toolbar">
                <div className="text-sm font-semibold">{t('editor.submissions.detailTitle')}</div>
                <div className="flex items-center gap-toolbar">
                  {selectedSubmissionDetail.execution_status !== 'cancelled' && (
                    <Button
                      id={`service-request-submission-cancel-detail-${selectedSubmissionDetail.submission_id}`}
                      variant="outline"
                      size="sm"
                      disabled={submissionActionId === selectedSubmissionDetail.submission_id}
                      onClick={() => handleCancelSubmission(selectedSubmissionDetail.submission_id)}
                    >
                      {t('editor.submissions.cancel')}
                    </Button>
                  )}
                  <Button
                    id={`service-request-submission-delete-detail-${selectedSubmissionDetail.submission_id}`}
                    variant="destructive"
                    size="sm"
                    disabled={submissionActionId === selectedSubmissionDetail.submission_id}
                    onClick={() => setSubmissionPendingDelete(selectedSubmissionDetail)}
                  >
                    {t('editor.submissions.delete')}
                  </Button>
                </div>
              </div>
              <FieldRow
                label={t('editor.submissions.status')}
                value={submissionStatusLabel(selectedSubmissionDetail.execution_status, t)}
              />
              {selectedSubmissionDetail.execution_status === 'awaiting_payment' && (
                <FieldRow
                  label={t('editor.submissions.paymentLink')}
                  value={
                    <SubmissionPaymentLinkCell
                      definitionId={definitionId}
                      submissionId={selectedSubmissionDetail.submission_id}
                    />
                  }
                />
              )}
              <FieldRow
                label={t('editor.submissions.formVersion')}
                value={t('editor.submissions.formVersionValue', {
                  version: selectedSubmissionDetail.definition_version_number,
                })}
              />
              <FieldRow
                label={t('editor.submissions.requesterUser')}
                value={
                  selectedSubmissionDetail.requester_user_name ?? '-'
                }
              />
              <FieldRow
                label={t('editor.submissions.client')}
                value={selectedSubmissionDetail.client_name ?? '-'}
              />
              <FieldRow
                label={t('editor.submissions.contact')}
                value={selectedSubmissionDetail.contact_name ?? '-'}
              />
              <FieldRow
                label={t('editor.submissions.ticketReference')}
                value={
                  selectedSubmissionDetail.created_ticket_id ? (
                    <Button
                      id={`service-request-submission-ticket-${selectedSubmissionDetail.submission_id}`}
                      type="button"
                      variant="ghost"
                      size="inline" className="text-[rgb(var(--color-primary-600))] hover:bg-transparent hover:underline"
                      onClick={() => openTicketDrawer(selectedSubmissionDetail.created_ticket_id)}
                    >
                      {selectedSubmissionDetail.created_ticket_display ?? selectedSubmissionDetail.created_ticket_id}
                    </Button>
                  ) : (
                    '-'
                  )
                }
              />
              <FieldRow
                label={t('editor.submissions.workflowReference')}
                value={
                  selectedSubmissionDetail.workflow_execution_id &&
                  WORKFLOW_RUN_ID_PATTERN.test(selectedSubmissionDetail.workflow_execution_id) ? (
                    <Link
                      id={`service-request-submission-workflow-run-${selectedSubmissionDetail.submission_id}`}
                      href={`/msp/workflows/runs/${selectedSubmissionDetail.workflow_execution_id}`}
                      className="text-[rgb(var(--color-primary-600))] hover:underline"
                    >
                      {selectedSubmissionDetail.workflow_execution_id}
                    </Link>
                  ) : (
                    selectedSubmissionDetail.workflow_execution_id ?? '-'
                  )
                }
              />
              <FieldRow
                label={t('editor.submissions.executionError')}
                value={selectedSubmissionDetail.execution_error_summary ?? '-'}
              />
              <SubmissionMappingPanel
                definitionId={definitionId}
                mappingRefreshKey={mappingRefreshKey}
                submissionId={selectedSubmissionDetail.submission_id}
                questionLabel={(key) => {
                  if (!key) return t('editor.submissions.mapping.emptyValue');
                  const field = getSchemaFields(data.form.schema).find((candidate) => candidate.key === key);
                  return field?.label || t('editor.answerMapping.unknownQuestion', { key });
                }}
                t={t}
                formatDate={formatDate}
                onApplied={async () => {
                  const detail = await getServiceRequestDefinitionSubmissionDetailAction(
                    definitionId,
                    selectedSubmissionDetail.submission_id
                  );
                  setSelectedSubmissionDetail(detail as DefinitionSubmissionDetail | null);
                }}
              />
              <div className="pt-head">
                <div className="text-sm font-semibold">{t('editor.submissions.historyTitle')}</div>
                {selectedSubmissionDetail.audit_events.length === 0 ? (
                  <div className="text-sm text-[rgb(var(--color-text-600))]">
                    {t('editor.submissions.historyEmpty')}
                  </div>
                ) : (
                  <ol className="mt-fact space-y-fact">
                    {selectedSubmissionDetail.audit_events.map((event) => (
                      <li key={event.audit_id} className="text-sm">
                        <span className="font-medium">
                          {t(`editor.submissions.historyOperations.${event.operation}`, {
                            defaultValue: event.operation,
                          })}
                        </span>
                        <span className="text-[rgb(var(--color-text-600))]">
                          {' · '}
                          {formatDate(new Date(event.timestamp), { dateStyle: 'medium', timeStyle: 'short' })}
                          {event.actor_name
                            ? ` · ${t('editor.submissions.historyActor', { actor: event.actor_name })}`
                            : ''}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <div id="service-request-submission-answers" className="pt-head space-y-head">
                <div className="text-sm font-semibold">{t('editor.submissions.answersTitle')}</div>
                {/* The answers as the requester gave them, read like the ticket reads them: a lookup
                    answer shows the person's name, never the stored id. */}
                <SubmissionAnswerList
                  formSchemaSnapshot={selectedSubmissionDetail.form_schema_snapshot}
                  payload={selectedSubmissionDetail.submitted_payload}
                  attachments={selectedSubmissionDetail.attachments ?? []}
                  format={{
                    locale,
                    yes: tCommon('yes', { defaultValue: 'Yes' }),
                    no: tCommon('no', { defaultValue: 'No' }),
                    referenceLabels: selectedSubmissionDetail.lookup_labels,
                    unresolved: t('editor.submissions.lookupUnavailable'),
                  }}
                  labels={{
                    noResponse: t('editor.submissions.noResponse'),
                    unnamedAttachment: t('editor.submissions.unnamedAttachment'),
                  }}
                />
              </div>
            </div>
          )}
        </Card>

          </div>

          <aside className="space-y-block lg:sticky lg:top-page-top lg:self-start lg:max-h-[calc(100dvh-var(--ui-topbar-height)-var(--ui-space-page-top)-var(--ui-space-page-edge))] lg:overflow-y-auto">
            <Card
              id="service-request-editor-preview"
              className="border-dashed border-2 border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-border-50))] overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-dashed border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-border-100))] px-tile-x py-list-row">
                <div className="flex items-center gap-toolbar">
                  <Eye className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                  <h2 className="text-sm font-semibold uppercase tracking-wide text-[rgb(var(--color-text-600))]">
                    {t('editor.preview.title')}
                  </h2>
                </div>
                <Badge size="sm" className="chip-primary uppercase tracking-wider border-transparent">
                  {t('editor.preview.badge')}
                </Badge>
              </div>

              <div className="space-y-block p-card" aria-hidden="true">
                <div className="space-y-head">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
                    {t('editor.preview.cardSubheading')}
                  </div>
                  <ServiceRequestCard
                    title={data.basics.name}
                    description={data.basics.description}
                    icon={data.basics.icon}
                    categoryLabel={data.basics.categoryName ?? data.basics.categoryId ?? t('editor.basics.uncategorized')}
                    fallbackCategory={t('editor.basics.uncategorized')}
                    noDescription={t('editor.linkage.noDescription')}
                  />
                </div>

                <div className="space-y-head">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
                    {t('editor.preview.formSubheading')}
                  </div>
                  <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] shadow-md">
                    <div className="flex items-center gap-toolbar border-b border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-inset">
                      <span className="h-2.5 w-2.5 rounded-full bg-[rgb(var(--color-accent-400))]" />
                      <span className="h-2.5 w-2.5 rounded-full bg-[rgb(var(--color-status-warning))]" />
                      <span className="h-2.5 w-2.5 rounded-full bg-[rgb(var(--color-status-success))]" />
                    </div>
                    <div className="p-card pointer-events-none select-none">
                      {getSchemaFields(data.form.schema).length > 0 ? (
                        /* The real portal renderer, so this preview cannot drift from the form. */
                        <ServiceRequestFormRenderer
                          fields={normalizeBasicFormSchema(data.form.schema).fields}
                          settings={normalizeBasicFormSchema(data.form.schema).settings}
                          values={{}}
                          onValueChange={() => {}}
                          disabled
                          idPrefix="service-request-editor-preview-field"
                          labels={{
                            selectPlaceholder: t('editor.form.selectOption'),
                          }}
                        />
                      ) : (
                        <p className="text-sm text-[rgb(var(--color-text-600))]">{t('editor.form.noFields')}</p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </Card>
          </aside>
        </div>
        <DeleteServiceRequestDefinitionDialog
          definition={
            isDeleteDialogOpen
              ? {
                  definition_id: data.definitionId,
                  name: data.basics.name,
                  lifecycle_state: data.lifecycleState,
                }
              : null
          }
          onClose={() => setIsDeleteDialogOpen(false)}
          onDeleted={() => router.push('/msp/service-requests')}
          onArchived={() => reloadDefinitionEditorState(data.definitionId)}
        />
        <ConfirmationDialog
          id="service-request-submission-delete-dialog"
          isOpen={submissionPendingDelete !== null}
          onClose={() => setSubmissionPendingDelete(null)}
          onConfirm={() => {
            if (!submissionPendingDelete) return;
            return handleDeleteSubmission(submissionPendingDelete.submission_id);
          }}
          title={t('editor.submissions.deleteDialog.title')}
          message={t('editor.submissions.deleteDialog.message', {
            name: submissionPendingDelete?.request_name ?? '',
          })}
          confirmLabel={t('editor.submissions.deleteDialog.confirm')}
          isConfirming={
            submissionPendingDelete !== null &&
            submissionActionId === submissionPendingDelete.submission_id
          }
        />
      </div>
    </RecordPage>
  );
}
