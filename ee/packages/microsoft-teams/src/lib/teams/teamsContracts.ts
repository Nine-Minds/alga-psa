import type {
  TeamsAllowedAction,
  TeamsCapability,
  TeamsInstallStatus,
  TeamsNotificationCategory,
} from './teamsShared';

export interface TeamsIntegrationStatusResponse {
  success: boolean;
  error?: string;
  integration?: {
    selectedProfileId: string | null;
    installStatus: TeamsInstallStatus;
    enabledCapabilities: TeamsCapability[];
    notificationCategories: TeamsNotificationCategory[];
    allowedActions: TeamsAllowedAction[];
    appId: string | null;
    botId: string | null;
    packageMetadata: Record<string, unknown> | null;
    lastError: string | null;
    defaultMeetingOrganizerUpn: string | null;
    defaultMeetingOrganizerObjectId: string | null;
    sendMeetingInvites: boolean;
    downloadRecordings: boolean;
    exposeRecordingsInPortal: boolean;
  };
}

export interface TeamsIntegrationExecutionState {
  selectedProfileId: string | null;
  installStatus: TeamsInstallStatus;
  enabledCapabilities: TeamsCapability[];
  allowedActions: TeamsAllowedAction[];
  appId: string | null;
  packageMetadata: Record<string, unknown> | null;
  defaultMeetingOrganizerUpn: string | null;
  defaultMeetingOrganizerObjectId: string | null;
  sendMeetingInvites: boolean;
  downloadRecordings: boolean;
  exposeRecordingsInPortal: boolean;
}

export interface TeamsIntegrationSettingsInput {
  selectedProfileId?: string | null;
  installStatus?: TeamsInstallStatus;
  enabledCapabilities?: TeamsCapability[];
  notificationCategories?: TeamsNotificationCategory[];
  allowedActions?: TeamsAllowedAction[];
  lastError?: string | null;
  defaultMeetingOrganizerUpn?: string | null;
  sendMeetingInvites?: boolean;
  downloadRecordings?: boolean;
  exposeRecordingsInPortal?: boolean;
}

export interface TeamsAppManifest {
  $schema: string;
  manifestVersion: string;
  version: string;
  id: string;
  developer: {
    name: string;
    websiteUrl: string;
    privacyUrl: string;
    termsOfUseUrl: string;
  };
  name: {
    short: string;
    full: string;
  };
  description: {
    short: string;
    full: string;
  };
  icons: {
    outline: string;
    color: string;
  };
  accentColor: string;
  staticTabs: Array<{
    entityId: string;
    name: string;
    contentUrl: string;
    websiteUrl: string;
    searchUrl: string;
    scopes: string[];
  }>;
  bots: Array<{
    botId: string;
    scopes: string[];
    supportsFiles: boolean;
    isNotificationOnly: boolean;
    commandLists: Array<{
      scopes: string[];
      commands: Array<{
        title: string;
        description: string;
      }>;
    }>;
  }>;
  composeExtensions: Array<{
    botId: string;
    commands: Array<{
      id: string;
      type: 'query' | 'action';
      title: string;
      description: string;
      context: string[];
      parameters?: Array<{
        name: string;
        title: string;
        description: string;
        inputType: string;
      }>;
      fetchTask?: boolean;
    }>;
  }>;
  activities: {
    activityTypes: Array<{
      type: string;
      description: string;
      templateText: string;
    }>;
  };
  authorization?: {
    permissions: {
      resourceSpecific: Array<{
        type: 'Application' | 'Delegated';
        name: string;
      }>;
    };
  };
  permissions: string[];
  validDomains: string[];
  webApplicationInfo: {
    id: string;
    resource: string;
  };
}

export interface TeamsAppPackageStatusResponse {
  success: boolean;
  error?: string;
  package?: {
    installStatus: TeamsInstallStatus;
    selectedProfileId: string;
    appId: string;
    botId: string;
    manifestVersion: string;
    packageVersion: string;
    brandingRevision: number;
    fileName: string;
    baseUrl: string;
    validDomains: string[];
    webApplicationInfo: {
      id: string;
      resource: string;
    };
    deepLinks: {
      myWork: string;
      ticketTemplate: string;
      projectTaskTemplate: string;
      approvalTemplate: string;
      timeEntryTemplate: string;
      contactTemplate: string;
    };
    manifest: TeamsAppManifest;
  };
}

export type TeamsBrandingIconProblem = 'too_large' | 'unsupported' | 'missing';

export interface TeamsBrandingValues {
  appName: string;
  accentColor: string;
  iconOrigin: 'default' | 'tenant_logo' | 'upload';
  /** The 192x192 icon as a data URL; null for the AlgaPSA icon. */
  iconPreview: string | null;
  /** The 32x32 icon as a data URL; null for the AlgaPSA icon. */
  outlinePreview: string | null;
  /** The small monochrome icon could not be made from the image. */
  outlineFallback: boolean;
}

export interface TeamsBrandingSettings {
  /** False until Teams itself is set up: there is nothing to brand yet. */
  configured: boolean;
  enabled: boolean;
  /** Raised whenever a new package has to be uploaded to Teams. */
  revision: number;
  saved: TeamsBrandingValues | null;
  /** The stored icon could not be read; packages use the AlgaPSA icon meanwhile. */
  iconUnavailable: boolean;
  tenantBranding: TeamsBrandingValues;
}

export interface TeamsBrandingSettingsResponse {
  success: boolean;
  error?: string;
  fieldErrors?: {
    appName?: 'required' | 'too_long';
    accentColor?: 'invalid_color';
    icon?: TeamsBrandingIconProblem;
  };
  settings?: TeamsBrandingSettings;
}

export interface TeamsBrandingIconPreviewResponse {
  success: boolean;
  error?: string;
  iconError?: TeamsBrandingIconProblem;
  iconPreview?: string;
  outlinePreview?: string;
  outlineFallback?: boolean;
}
