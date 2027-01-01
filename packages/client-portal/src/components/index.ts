/**
 * @alga-psa/client-portal - Components
 */

export { ClientExtensionsMenu } from './ClientExtensionsMenu';

export { ClientDashboard } from './dashboard/ClientDashboard';

export { default as AppointmentsPage } from './appointments/AppointmentsPage';
export { AppointmentRequestDetailsPage } from './appointments/AppointmentRequestDetailsPage';
export { RequestAppointmentModal } from './appointments/RequestAppointmentModal';

export { default as BillingOverview } from './billing/BillingOverview';
export { default as QuoteDetailPage } from './billing/QuoteDetailPage';
export { default as QuoteLinkDecisionPanel, type QuoteLinkDecisionPanelProps, type QuoteLinkAgreement } from './billing/QuoteLinkDecisionPanel';
export { QuoteDocumentView } from './billing/QuoteDocumentView';
export { PublicQuoteReview } from './billing/PublicQuoteReview';

export { default as ClientDocumentsPage } from './documents/ClientDocumentsPage';
export { PaymentRedirect } from './billing/PaymentRedirect';
export { default as PaymentSuccessContent } from './billing/PaymentSuccessContent';
export { PaymentUnavailable } from './billing/PaymentUnavailable';

export { default as ProjectsOverviewPage } from './projects/ProjectsOverviewPage';
export { default as ProjectDetailView } from './projects/ProjectDetailView';
export { default as ProjectDetailsContainer } from './projects/ProjectDetailsContainer';

export { TicketDetails } from './tickets/TicketDetails';
export { TicketList } from './tickets/TicketList';
export { default as TicketDetailsContainer } from './tickets/TicketDetailsContainer';

export { ClientProfile } from './profile/ClientProfile';

export { default as ClientPortalSettingsPage } from './settings/ClientPortalSettingsPage';

export { SwitchToMSPButton } from './account/SwitchToMSPButton';
export { default as ClientAccount } from './account/ClientAccount';
export { default as LicenseManagementPage } from './account/LicenseManagementPage';

export { default as ClientPortalLayout } from './layout/ClientPortalLayout';
export { ClientDevicesPage } from './assets/ClientDevicesPage';
export { ClientEquipmentPage } from './assets/ClientEquipmentPage';

// Fixed portal reports; each one is off until the MSP grants its permission.
export { default as ServiceSummaryReport } from './reports/ServiceSummaryReport';
export { ClientReportsShell, type ClientReportsShellProps } from './reports/ClientReportsShell';
export {
  CLIENT_PORTAL_REPORTS,
  clientPortalReport,
  clientPortalReportGranted,
  grantedClientPortalReports,
  type ClientPortalReportAccess,
  type ClientPortalReportEntry,
  type ClientPortalReportKey,
} from './reports/clientPortalReports';
export { ClientWarrantyReport } from './reports/ClientWarrantyReport';
export { ClientAuditReportList } from './reports/ClientAuditReportList';
export { ClientAuditReportDetail } from './reports/ClientAuditReportDetail';
export {
  ClientPortalPageProvider,
  useClientPortalHeader,
  useSetClientPortalHeader,
} from './layout/ClientPortalPageContext';
export type { PageHeaderState } from './layout/ClientPortalPageContext';

export { default as ClientPortalTenantDiscovery } from './auth/ClientPortalTenantDiscovery';

// Knowledge Base
export { ClientKBPage, ClientKBArticleView } from './kb';

// Appliance Licenses (C6)
export { default as ClientLicensesPage } from './licenses/ClientLicensesPage';

// Requester task thread (L4c): the app supplies the implementation, the package owns the capability gate.
export { RequesterTaskConversationProvider, RequesterSharedTasksProvider, useRequesterSharedTaskIds } from './projects/RequesterTaskConversation';
export type { RequesterTaskConversationProps } from './projects/RequesterTaskConversation';

export { ClientCheckoutLedgerPage } from './checkouts/ClientCheckoutLedgerPage';
