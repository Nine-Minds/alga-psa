'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { PreviewClientCadenceChangeInput } from '@alga-psa/shared/billingClients/clientCadencePeriodValue';
import type { ClientCadenceChangePreview } from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';
import type { ClientQuickViewContactOption, ClientLocationContact, ClientLocationMutation, IClient, IClientLocation, ClientLocationView, IClientWithLocation, ITicket, ITicketCategory, IBoard, IUser, ITag, ISlaPolicy, SurveyClientSatisfactionSummary, IOnlineMeeting } from '@alga-psa/types';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ClientSoftwareSummaryParams, ClientSoftwareSummaryResponse } from '@alga-psa/types';

export interface QuickAddTicketRenderProps {
  id?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTicketAdded: (ticket: ITicket) => void;
  prefilledClient?: { id: string; name: string };
  prefilledContact?: { id: string; name: string };
  prefilledDescription?: string;
}

export interface TicketFormOptions {
  statusOptions: any[];
  priorityOptions: any[];
  boardOptions: any[];
  categories: any[];
  tags: any[];
  users: any[];
}

export interface SurveySummaryRenderProps {
  summary: SurveyClientSatisfactionSummary | null;
}

export interface ClientAssetsRenderProps {
  clientId: string;
}

export interface ClientAuditsRenderProps {
  clientId: string;
}

export interface ClientServiceSummaryRenderProps {
  clientId: string;
  clientName: string;
}

export interface LocationEquipmentRenderProps {
  locationId: string;
  locationName?: string | null;
  clientId: string;
}

export interface QuickViewLocationEquipmentRenderProps extends LocationEquipmentRenderProps {
  sourceProjectId?: string;
}

export interface HourBlocksSectionRenderProps {
  clientId: string;
  currencyCode?: string;
}

export interface ClientOpportunitiesRenderProps {
  clientId: string;
  clientName: string;
  clientLifecycleStatus?: string | null;
}

export interface ClientBillingProfileSpendRenderProps {
  clientId: string;
}

export interface ClientUnresolvedChargeReviewRenderProps {
  clientId: string;
  windowStart: string;
  windowEnd: string;
}

export interface ClientTicketsRenderProps {
  clientId: string;
  clientName?: string;
  initialBoards?: IBoard[];
  initialStatuses?: any[];
  initialPriorities?: any[];
  initialCategories?: ITicketCategory[];
  /**
   * R9: the category list shows a standard category once across ITIL boards, so a ticket can carry
   * another board's copy of a listed row. Maps that copy to the one in `initialCategories` so the
   * row's label resolves instead of reading "Unknown Category".
   */
  initialCategoryAliases?: Readonly<Record<string, string>>;
  initialTags?: ITag[];
  initialUsers?: IUser[];
}

export interface ClientRecurringTicketsRenderProps {
  clientId: string;
}

export interface ContactTicketsRenderProps {
  contactId: string;
  contactName?: string;
  clientId?: string;
  clientName?: string;
  initialBoards?: IBoard[];
  initialStatuses?: any[];
  initialPriorities?: any[];
  initialCategories?: ITicketCategory[];
  /** See `ClientTicketsRenderProps.initialCategoryAliases`. */
  initialCategoryAliases?: Readonly<Record<string, string>>;
  initialTags?: ITag[];
  initialUsers?: IUser[];
}

export interface ContractWizardRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete: () => void;
  clientId: string;
}

export interface ContractQuickAddRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
  clientId: string;
}

export interface HourBlocksRenderProps {
  clientId: string;
  currencyCode?: string;
}

export interface TeamsMeetingCapability {
  available: boolean;
  reason?: string;
  recordingsAvailable?: boolean;
  recordingReason?: string;
  sendMeetingInvites?: boolean;
}

export interface ScheduleTeamsMeetingFromClientInput {
  subject: string;
  startDateTime: string | Date;
  endDateTime: string | Date;
  client_id?: string | null;
  contact_name_id?: string | null;
  /** The opportunity the logged interaction belongs to, when scheduled from a deal. */
  opportunity_id?: string | null;
  /** Free-form interaction notes; the join link is appended server-side. */
  notes?: string | null;
  attendees?: Array<{ emailAddress: string; name?: string }>;
  /** Who the logged interaction belongs to — distinct from the Teams organizer. Defaults to the creator. */
  interactionUserId?: string;
  /** Also place the meeting on an AlgaPSA calendar. */
  createScheduleEntry?: boolean;
  /** Whose AlgaPSA calendar to book — distinct from the Teams invitees. Defaults to the creator. */
  scheduleAssignedUserIds?: string[];
}

export interface ScheduleTeamsMeetingFromClientResult {
  success: boolean;
  data?: {
    /** Null when the meeting was attached to an existing schedule entry (no interaction is created). */
    interaction_id: string | null;
    meeting_id: string;
    schedule_entry_id: string | null;
    join_url: string;
  };
  error?: string;
}

/**
 * Feature slots the app-owned co-managed integration supplies once it has
 * resolved capability admission and client read authority. The integration
 * supplies the tab only; the client header carries no co-managed UI. A null
 * slots value means "no feature UI" and the ordinary client renders.
 */
export interface ClientCoManagedSlots {
  /** The stable `co-managed` entry registered in the client tab registry. */
  tab: TabContent;
}

export interface ClientCoManagedIntegrationProps {
  clientId: string;
  clientName: string;
  /** Instance-specific prefix so a full page and a drawer can coexist. */
  idPrefix: string;
  /** Validated query value selecting a relationship. */
  relationshipId?: string | null;
  /** Opens a registered client tab in place without a server navigation. */
  onOpenTab?: (tabId: string) => void;
  /** Optional server-seeded seat-trial recovery eligibility (skips mount-time client probe when provided). */
  initialSeatTrialRecovery?: boolean | PromiseLike<boolean>;
  /** Render the client body with the current feature slots (or none). */
  children: (slots: ClientCoManagedSlots | null) => ReactNode;
}

export type RenderClientCoManagedIntegration = (props: ClientCoManagedIntegrationProps) => ReactNode;

export interface ClientCrossFeatureCallbacks {
  /** Read this client's tags under the drawer's client and source-project policies. */
  loadClientQuickViewTags?: (clientId: string, sourceProjectId?: string) => Promise<ITag[] | ActionMessageError | ActionPermissionError>;
  /** Server boundary for client quick-view reads; checks client and optional source-project access and masks fields. */
  loadClientQuickView?: (clientId: string, sourceProjectId?: string) => Promise<IClientWithLocation | null>;
  /** Minimal, scoped contact options for the quick-view default-contact picker. */
  loadClientQuickViewContacts?: (clientId: string, sourceProjectId?: string) => Promise<ClientQuickViewContactOption[]>;
  /** Server boundary for partial quick-view updates; preserves hidden fields and returns a masked row. */
  updateClientQuickView?: (
    clientId: string,
    patch: Partial<Omit<IClient, 'account_manager_full_name'>>,
    sourceProjectId?: string,
  ) => Promise<IClientWithLocation | IClient | ActionMessageError | ActionPermissionError | null>;
  /** Authorization and field-mask boundary for locations shown inside a quick view. */
  loadClientQuickViewLocations?: (clientId: string, sourceProjectId?: string) => Promise<ClientLocationView[] | null>;
  loadClientQuickViewLocationContacts?: (clientId: string, sourceProjectId?: string) => Promise<Record<string, ClientLocationContact[]>>;
  /** Partial location update that preserves fields hidden from this quick view. */
  updateClientQuickViewLocation?: (
    clientId: string,
    locationId: string,
    patch: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>,
    sourceProjectId?: string,
  ) => Promise<void | ActionMessageError | ActionPermissionError>;
  mutateClientQuickViewLocation?: (
    clientId: string, mutation: ClientLocationMutation, sourceProjectId?: string,
  ) => Promise<void | ActionMessageError | ActionPermissionError>;
  previewClientCadenceChange?: (
    input: PreviewClientCadenceChangeInput
  ) => Promise<ClientCadenceChangePreview | ActionMessageError | ActionPermissionError>;
  renderQuickAddTicket: (props: QuickAddTicketRenderProps) => ReactNode;
  getTicketFormOptions: () => Promise<TicketFormOptions>;
  renderSurveySummaryCard: (props: SurveySummaryRenderProps) => ReactNode;
  renderClientAssets: (props: ClientAssetsRenderProps) => ReactNode;
  /**
   * Optional: the client's site audits (the assets-owned list, pre-filtered to
   * this client). Absent in AlgaDesk and in the quick view.
   */
  renderClientAudits?: (props: ClientAuditsRenderProps) => ReactNode;
  /**
   * Optional: held equipment for a client location (F060 / F061).
   * Owned by `@alga-psa/assets`, which `@alga-psa/clients` must not depend on.
   * Absent in AlgaDesk, quick view, and the client portal.
   */
  renderQuickViewLocationEquipment?: (props: QuickViewLocationEquipmentRenderProps) => ReactNode;
  renderLocationEquipment?: (props: LocationEquipmentRenderProps) => ReactNode;
  /**
   * asset:read probe for the Audits tab. The tab is gated on the real
   * permission, not merely on the callback being supplied, so a user without
   * asset:read never opens it onto a refusal — and the Install base tile's
   * "Site audits" link, which keys off the tab existing, hides with it.
   */
  hasClientAuditsAccess?: () => Promise<boolean>;
  /**
   * Optional: the client service summary report, pre-filtered to this client.
   * Owned by the reporting package via the composition layer. Absent in
   * AlgaDesk and in the quick view.
   */
  renderClientServiceSummary?: (props: ClientServiceSummaryRenderProps) => ReactNode;
  /**
   * Access probe for the Service summary tab: internal user, reports:read,
   * the tenant's tier, and this client being inside the viewer's client scope.
   * Asking the server (rather than inferring it from the renderer being
   * supplied) keeps a portfolio-restricted user from opening a tab onto a
   * refusal for a client they may not read.
   */
  hasClientServiceSummaryAccess?: (clientId: string) => Promise<boolean>;
  /**
   * Optional: client-level software inventory (aggregate across the client's assets).
   * Owned by the assets package, which the clients package must not depend on.
   * Absent in AlgaDesk, where the Software surface is not offered.
   */
  getClientSoftwareSummary?: (params: ClientSoftwareSummaryParams) => Promise<ClientSoftwareSummaryResponse | ActionMessageError | ActionPermissionError>;
  /** Optional: prepaid hour blocks on the client billing tab (billing owns the component; clients must not import it directly). */
  renderHourBlocksSection?: (props: HourBlocksSectionRenderProps) => ReactNode;
  /** Optional: the Opportunities tab on client detail (provided by the composition layer when the module is available). */
  renderClientOpportunities?: (props: ClientOpportunitiesRenderProps) => ReactNode;
  /**
   * Optional: spend broken down by billing profile. Lives in the billing
   * package, which the clients package must not depend on, so it arrives
   * through this seam. Renders nothing for a single-profile client.
   */
  renderClientBillingProfileSpend?: (props: ClientBillingProfileSpendRenderProps) => ReactNode;
  /**
   * Optional: the queue of time entries and usage records with no contract
   * line, and the two remedies for them. Also lives in the billing package.
   */
  renderClientUnresolvedChargeReview?: (props: ClientUnresolvedChargeReviewRenderProps) => ReactNode;
  renderClientTickets: (props: ClientTicketsRenderProps) => ReactNode;
  /** Optional: the Recurring tickets tab on client detail (the tickets package owns the component; clients must not import it). */
  renderClientRecurringTickets?: (props: ClientRecurringTicketsRenderProps) => ReactNode;
  renderContactTickets: (props: ContactTicketsRenderProps) => ReactNode;
  renderContractWizard?: (props: ContractWizardRenderProps) => ReactNode;
  renderContractQuickAdd?: (props: ContractQuickAddRenderProps) => ReactNode;
  /** Optional: the Hour Blocks section on client detail (provided by the composition layer). */
  renderHourBlocks?: (props: HourBlocksRenderProps) => ReactNode;
  /** Open a ticket in the shared drawer, keeping the current page underneath. */
  openTicketDetails?: (ticketId: string) => Promise<void>;
  getTeamsMeetingCapability?: () => Promise<TeamsMeetingCapability>;
  scheduleTeamsMeeting?: (input: ScheduleTeamsMeetingFromClientInput) => Promise<ScheduleTeamsMeetingFromClientResult>;
  refreshMeetingRecordings?: (meetingId: string) => Promise<IOnlineMeeting | ActionMessageError | ActionPermissionError>;
  getSlaPolicies: () => Promise<ISlaPolicy[]>;
  /**
   * Optional: app-owned co-managed integration for the client record. When
   * absent (AlgaDesk, community, or a deployment without the feature) the
   * ordinary client renders with no feature slots.
   */
  renderClientCoManagedIntegration?: RenderClientCoManagedIntegration;
  /**
   * Optional: Enterprise marketplace attributed subscriptions & shared-pool
   * allocations panel (`marketplace-subscriptions` flag, Pro/EE only). Absent in CE/AlgaDesk.
   */
  renderClientMarketplaceAllocations?: (props: { clientId: string }) => ReactNode;
}

const ClientCrossFeatureContext = createContext<ClientCrossFeatureCallbacks | null>(null);

export function useClientCrossFeature(): ClientCrossFeatureCallbacks {
  const ctx = useContext(ClientCrossFeatureContext);
  if (!ctx) {
    throw new Error(
      'useClientCrossFeature must be used within a ClientCrossFeatureProvider. ' +
      'Wrap your client page in a provider from the composition layer.'
    );
  }
  return ctx;
}

export function useOptionalClientCrossFeature(): ClientCrossFeatureCallbacks | null {
  return useContext(ClientCrossFeatureContext);
}

export function ClientCrossFeatureProvider({
  value,
  children,
}: {
  value: ClientCrossFeatureCallbacks;
  children: ReactNode;
}) {
  return (
    <ClientCrossFeatureContext.Provider value={value}>
      {children}
    </ClientCrossFeatureContext.Provider>
  );
}
