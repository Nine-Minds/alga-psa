// Survey interfaces define the data contracts between server actions/services and UI components.
// These should remain frontend-friendly to avoid leaking database column naming conventions.

export interface SurveyDashboardFilters {
  timeZone?: string;
  startDate?: string;
  endDate?: string;
  clientId?: string;
  technicianId?: string;
  templateId?: string;
}

export interface SurveyDashboardMetrics {
  totalInvitations: number;
  totalResponses: number;
  responseRate: number;
  averageRating: number | null;
  outstandingInvitations: number;
  recentNegativeResponses: number;
}

export interface SurveyTrendPoint {
  date: string;
  averageRating: number | null;
  responseCount: number;
}

export interface SurveyDistributionBucket {
  rating: number;
  count: number;
  percentage: number;
}

export interface SurveyIssueSummary {
  responseId: string;
  ticketId: string | null;
  projectId?: string | null;
  projectNumber?: string | null;
  ticketNumber: string | null;
  clientName: string | null;
  comment: string | null;
  rating: number;
  submittedAt: string;
  assignedAgentName: string | null;
}

/**
 * One answer of a designed response form, already rendered as text against the
 * version that was answered. A response from before the designer carries none,
 * and its rating and comment columns say everything it said.
 */
export interface SurveyAnswerSummary {
  key: string;
  label: string;
  value: string;
}

export interface SurveyResponseListItem {
  responseId: string;
  ticketId: string | null;
  projectId?: string | null;
  projectNumber?: string | null;
  ticketNumber: string | null;
  clientName: string | null;
  contactName: string | null;
  rating: number;
  comment: string | null;
  submittedAt: string;
  technicianName: string | null;
  /** Every answer the designed form collected, beyond the score and comment. */
  answers?: SurveyAnswerSummary[];
}

export interface SurveyResponsePage {
  items: SurveyResponseListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface SurveyQuestionDistributionOption {
  value: string;
  label: string;
  count: number;
  percentage: number;
}

/** How a choice question was answered across a template's published versions. */
export interface SurveyQuestionDistribution {
  key: string;
  label: string;
  type: string;
  totalAnswers: number;
  options: SurveyQuestionDistributionOption[];
}

export interface SurveyDashboardData {
  metrics: SurveyDashboardMetrics;
  trend: SurveyTrendPoint[];
  distribution: SurveyDistributionBucket[];
  topIssues: SurveyIssueSummary[];
  recentResponses: SurveyResponseListItem[];
}

export interface SurveyClientSatisfactionSummary {
  clientId: string;
  clientName: string | null;
  totalResponses: number;
  averageRating: number | null;
  lastResponseAt: string | null;
  responseRate: number | null;
  trend: SurveyTrendPoint[];
}

/**
 * One client's satisfaction inside a reporting window, with the all-time
 * average alongside it for context. Period-bounded counterpart of
 * {@link SurveyClientSatisfactionSummary}.
 */
/** Period and all-time ratings are normalized to five points using each response’s stored scale. */
export interface SurveyClientPeriodSummary {
  clientId: string;
  periodAverageRating: number | null;
  periodResponseCount: number;
  periodInvitationCount: number;
  /** Invitations sent in the period that were answered by its end, as a percentage. */
  periodResponseRate: number | null;
  allTimeAverageRating: number | null;
  allTimeResponseCount: number;
}

export interface SurveyTicketSatisfactionSummary {
  ticketId: string;
  ticketNumber: string | null;
  latestResponseRating: number | null;
  latestResponseComment: string | null;
  latestResponseAt: string | null;
  totalResponses: number;
}
