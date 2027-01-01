import axios, { AxiosInstance } from 'axios';
import { microsoftIssuerKindFromSource, resolveMicrosoftOAuthAuthority } from '@alga-psa/shared/services/email/microsoftAuthority';
import { getMicrosoftGraphBaseUrl, getMicrosoftTokenUrl } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import {
  MICROSOFT_OAUTH_FAILURE_ERROR_CODES,
  classifySafeMicrosoftOAuthFailure,
  formatMicrosoftOAuthFailureForMailboxFlow,
  toSafeMicrosoftOAuthFailure,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { BaseCalendarAdapter, type CalendarEventChange } from './base/BaseCalendarAdapter';
import type { CalendarProviderConfig, ExternalCalendarEvent, ScheduleOccurrenceException } from '@alga-psa/types';
import { parseCalendarDateTime, toIanaTimeZone } from '@alga-psa/core';
import { formatInTimeZone } from 'date-fns-tz';
import { type GraphRecurrence, sameGraphRecurrence, toGraphRecurrence, withNativeGraphWeekStart } from '../../../utils/calendar/graphRecurrence';
import { resolveMicrosoftConsumerProfileConfig } from '../../../microsoftConsumerProfileResolution';
import { getAdminConnection, tenantDb } from '@alga-psa/db';
import { CalendarProviderService } from '../CalendarProviderService';
import { isRequestUrlOnGraphOrigin, isTrustedGraphDeltaLink } from './graphLinkGuard';
import { getWebhookBaseUrl } from '../../../utils/email/webhookHelpers';

/**
 * Microsoft Graph API adapter for calendar synchronization
 * Handles OAuth authentication, webhook subscriptions, and event management
 */
// Graph requires an explicit ID filter when expanding legacy properties.
const ALGA_PROPERTY_PREFIX = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name ';
const ALGA_PROPERTY_NAMES = [
  'AlgaRRULE', 'alga-entry-id', 'alga-assigned-user-ids', 'alga-tenant',
  'alga-work-item-id', 'alga-work-item-type', 'alga-calendar-marker-name',
  'alga-calendar-marker-note-count', 'alga-calendar-marker-notes-format',
];
const ALGA_PROPERTIES_EXPAND = `singleValueExtendedProperties($filter=${ALGA_PROPERTY_NAMES.map(name => `id eq '${ALGA_PROPERTY_PREFIX}${name}'`).join(' or ')})`;
// Graph omits type/seriesMasterId/recurrence unless asked, and without them an
// expanded occurrence is indistinguishable from a standalone event.
const EVENT_SELECT = 'id,subject,body,start,end,location,attendees,recurrence,type,seriesMasterId,originalStart,webLink,createdDateTime,lastModifiedDateTime,organizer,isAllDay,sensitivity,categories,showAs';
const ALGA_RRULE_ID = `${ALGA_PROPERTY_PREFIX}AlgaRRULE`;
const DAY_MS = 86_400_000;

function graphEventMissing(error: any): boolean {
  return error?.response?.status === 404 || error?.response?.data?.error?.code === 'ErrorItemNotFound';
}

const GRAPH_WEEKDAYS: Record<string, string> = {
  monday: 'MO', tuesday: 'TU', wednesday: 'WE', thursday: 'TH',
  friday: 'FR', saturday: 'SA', sunday: 'SU',
};
const GRAPH_INDEXES: Record<string, string> = {
  first: '1', second: '2', third: '3', fourth: '4', last: '-1',
};

/**
 * Convert Graph's native recurrence object (pattern + range) to an RRULE line.
 * Outlook series created outside Alga carry no AlgaRRULE property, so without
 * this they imported as one entry per occurrence.
 */
export function graphRecurrenceToRRULE(recurrence: any): string | null {
  const pattern = recurrence?.pattern;
  const range = recurrence?.range;
  if (!pattern?.type) return null;

  const parts: string[] = [];
  const interval = Number(pattern.interval) > 1 ? Number(pattern.interval) : undefined;
  const byDay = (pattern.daysOfWeek || [])
    .map((day: string) => GRAPH_WEEKDAYS[String(day).toLowerCase()])
    .filter(Boolean)
    .join(',');
  const ordinal = pattern.index ? GRAPH_INDEXES[String(pattern.index).toLowerCase()] : undefined;

  switch (String(pattern.type).toLowerCase()) {
    case 'daily':
      parts.push('FREQ=DAILY');
      break;
    case 'weekly':
      parts.push('FREQ=WEEKLY');
      if (byDay) parts.push(`BYDAY=${byDay}`);
      break;
    case 'absolutemonthly':
      parts.push('FREQ=MONTHLY');
      if (pattern.dayOfMonth) parts.push(`BYMONTHDAY=${pattern.dayOfMonth}`);
      break;
    case 'relativemonthly':
      parts.push('FREQ=MONTHLY');
      if (byDay) parts.push(`BYDAY=${byDay.split(',').map((day: string) => `${ordinal ?? '1'}${day}`).join(',')}`);
      break;
    case 'absoluteyearly':
      parts.push('FREQ=YEARLY');
      if (pattern.month) parts.push(`BYMONTH=${pattern.month}`);
      if (pattern.dayOfMonth) parts.push(`BYMONTHDAY=${pattern.dayOfMonth}`);
      break;
    case 'relativeyearly':
      parts.push('FREQ=YEARLY');
      if (pattern.month) parts.push(`BYMONTH=${pattern.month}`);
      if (byDay) parts.push(`BYDAY=${byDay.split(',').map((day: string) => `${ordinal ?? '1'}${day}`).join(',')}`);
      break;
    default:
      return null;
  }

  if (interval) parts.splice(1, 0, `INTERVAL=${interval}`);

  const rangeType = range?.type ? String(range.type).toLowerCase() : 'noend';
  if (rangeType === 'enddate' && range?.endDate) {
    parts.push(`UNTIL=${String(range.endDate).replace(/-/g, '')}`);
  } else if (rangeType === 'numbered' && range?.numberOfOccurrences) {
    parts.push(`COUNT=${range.numberOfOccurrences}`);
  }

  return withNativeGraphWeekStart([`RRULE:${parts.join(';')}`], recurrence)[0];
}

export class MicrosoftCalendarAdapter extends BaseCalendarAdapter {
  private httpClient: AxiosInstance;
  private baseUrl = getMicrosoftGraphBaseUrl();
  private authenticatedUserEmail: string | undefined;
  private calendarId: string;
  private categoryConsentWarning?: string;

  constructor(config: CalendarProviderConfig, private readonly signal?: AbortSignal) {
    super(config);
    if (config.error_message?.startsWith('Outlook calendar categories are unavailable.')) this.categoryConsentWarning = config.error_message;

    // Get calendar ID from config
    this.calendarId = config.calendar_id || 'calendar';

    // Create axios instance with default headers
    this.httpClient = axios.create({
      baseURL: this.baseUrl,
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 30000,
      signal,
    });

    // Add request interceptor to include auth token
    this.httpClient.interceptors.request.use(async (config) => {
      await this.ensureValidToken();
      // Never attach the bearer to a URL outside the configured Graph origin (F033).
      if (this.accessToken && isRequestUrlOnGraphOrigin(config.url, this.baseUrl)) {
        config.headers.Authorization = `Bearer ${this.accessToken}`;
      }
      return config;
    });
  }

  /**
   * Build Microsoft Graph base path for the configured calendar
   */
  private getCalendarBasePath(): string {
    const configuredCalendarId = (this.calendarId || '').trim();

    // If no calendar ID configured or it's 'calendar', use /me/calendar
    if (!configuredCalendarId || configuredCalendarId === 'calendar') {
      return '/me/calendar';
    }

    // If we have the authenticated user's email, check if this is their calendar
    if (this.authenticatedUserEmail) {
      // For now, assume all calendars use /me/calendar unless explicitly specified
      // In the future, we could support /users/{userId}/calendars/{calendarId}
      return '/me/calendar';
    }

    // Fallback: use /me/calendar
    return '/me/calendar';
  }

  /**
   * Load stored credentials from the provider configuration
   */
  protected async loadCredentials(): Promise<void> {
    try {
      const vendorConfig = this.config.provider_config || {};

      // Check if OAuth tokens are available in provider config
      if (!vendorConfig.accessToken || !vendorConfig.refreshToken) {
        throw new Error('OAuth tokens not found in provider configuration. Please complete OAuth authorization.');
      }

      this.accessToken = vendorConfig.accessToken;
      this.refreshToken = vendorConfig.refreshToken;
      this.tokenExpiresAt = vendorConfig.tokenExpiresAt ? new Date(vendorConfig.tokenExpiresAt) : new Date();

      this.log('info', 'Loaded Microsoft OAuth credentials from provider configuration');
    } catch (error) {
      throw this.handleError(error, 'loadCredentials');
    }
  }

  /**
   * Fetch the authenticated user's email address from /me endpoint
   */
  private async loadAuthenticatedUserEmail(): Promise<void> {
    try {
      const response = await this.httpClient.get('/me', {
        params: {
          $select: 'userPrincipalName,mail'
        }
      });

      this.authenticatedUserEmail = response.data.userPrincipalName || response.data.mail;

      if (this.authenticatedUserEmail) {
        this.log('info', 'Loaded authenticated user email', {
          email: this.authenticatedUserEmail
        });
      }
    } catch (error) {
      this.log('warn', 'Failed to load authenticated user email', error);
    }
  }

  /**
   * Refresh the access token using Microsoft OAuth
   */
  protected async refreshAccessToken(): Promise<void> {
    try {
      if (!this.refreshToken) {
        throw new Error('No refresh token available');
      }

      const microsoftProfile = await resolveMicrosoftConsumerProfileConfig(this.config.tenant, 'calendar');
      if (microsoftProfile.status !== 'ready') {
        throw new Error(
          microsoftProfile.message || 'Microsoft Calendar binding is not configured'
        );
      }

      const clientId = microsoftProfile.clientId;
      const clientSecret = microsoftProfile.clientSecret;
      if (!clientId || !clientSecret) {
        throw new Error('Microsoft OAuth credentials not configured');
      }

      // Same authority the authorize step used (same profile, same resolver).
      const tokenUrl = getMicrosoftTokenUrl(
        resolveMicrosoftOAuthAuthority({
          issuerKind: microsoftIssuerKindFromSource(microsoftProfile.credentialSource),
          profileTenantId: microsoftProfile.microsoftTenantId,
        })
      );

      // Omit scope on refresh: this preserves each refresh token's granted scopes.
      // Older connections can still sync event bodies and get a category-specific reconnect warning.
      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token'
      });

      const response = await axios.post(tokenUrl, params.toString(), {
        signal: this.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const { access_token, refresh_token, expires_in } = response.data;

      if (!access_token) {
        throw new Error('Failed to obtain new access token');
      }

      this.accessToken = access_token;
      if (refresh_token) {
        this.refreshToken = refresh_token;
      }

      // Calculate expiry with 5-minute buffer
      const expiryTime = new Date(Date.now() + (expires_in - 300) * 1000);
      this.tokenExpiresAt = expiryTime;

      // Update stored credentials
      await this.updateStoredCredentials();

      this.log('info', 'Access token refreshed successfully');
    } catch (error) {
      // Classify Microsoft's OAuth error body (AADSTS) before the generic
      // wrapper, which only reads Graph-style error.code/message. Only safe
      // fields are carried; never the axios config/body.
      const safeFailure = toSafeMicrosoftOAuthFailure(error);
      const failureKind = classifySafeMicrosoftOAuthFailure(safeFailure);
      if (failureKind) {
        this.log('error', 'Microsoft Calendar token refresh rejected', safeFailure);
        const wrapped = new Error(formatMicrosoftOAuthFailureForMailboxFlow(failureKind));
        Object.assign(wrapped, {
          status: safeFailure.status,
          code: MICROSOFT_OAUTH_FAILURE_ERROR_CODES[failureKind],
          microsoftOAuthFailureKind: failureKind,
          microsoftOAuthFailure: safeFailure,
        });
        throw wrapped;
      }
      throw this.handleError(error, 'refreshAccessToken');
    }
  }

  /**
   * Update stored credentials with new tokens
   */
  private async updateStoredCredentials(): Promise<void> {
    try {
      // Update the provider config with new tokens
      if (this.config.provider_config) {
        this.config.provider_config.accessToken = this.accessToken;
        this.config.provider_config.refreshToken = this.refreshToken;
        this.config.provider_config.tokenExpiresAt = this.tokenExpiresAt?.toISOString();
      }
      
      // Persist to database via provider service to ensure encryption rules apply
      const providerService = new CalendarProviderService();
      await providerService.updateProvider(this.config.id, this.config.tenant, {
        vendorConfig: {
          accessToken: this.accessToken,
          refreshToken: this.refreshToken,
          tokenExpiresAt: this.tokenExpiresAt?.toISOString() || null
        }
      });
    } catch (error) {
      this.log('warn', 'Failed to update stored credentials', error);
    }
  }

  /**
   * Connect to Microsoft Calendar and authenticate
   */
  async connect(): Promise<void> {
    try {
      await this.ensureValidToken();
      await this.loadAuthenticatedUserEmail();
      this.log('info', 'Connected to Microsoft Calendar successfully');
    } catch (error) {
      throw this.handleError(error, 'connect');
    }
  }

  /**
   * Create an event in Microsoft Calendar
   */
  async createEvent(event: ExternalCalendarEvent): Promise<ExternalCalendarEvent> {
    try {
      await this.ensureValidToken();

      const calendarBase = this.getCalendarBasePath();
      const series = event.recurrence?.length ? toGraphRecurrence(event.start, event.recurrence) : undefined;
      if (event.categories?.length) event.categories = await this.ensureMasterCategories(event.categories);
      const eventData: any = {
        subject: event.title,
        body: {
          contentType: 'HTML',
          content: event.description || ''
        },
        start: this.toGraphDateTime(event.start),
        end: this.toGraphDateTime(event.end),
        location: event.location ? {
          displayName: event.location
        } : undefined,
        isAllDay: !event.start.dateTime && !!event.start.date,
        showAs: event.status === 'cancelled' ? 'free' : 'busy',
        sensitivity: event.visibility === 'private' ? 'private' : 'normal',
        categories: event.categories
      };

      // Add attendees if provided
      if (event.attendees && event.attendees.length > 0) {
        eventData.attendees = event.attendees.map(attendee => ({
          emailAddress: {
            address: attendee.email,
            name: attendee.name
          },
          type: 'required',
          status: {
            response: attendee.responseStatus === 'accepted' ? 'accepted' :
                     attendee.responseStatus === 'declined' ? 'declined' :
                     attendee.responseStatus === 'tentative' ? 'tentative' : 'none'
          }
        }));
      }

      // Add recurrence if provided
      if (series) {
        eventData.recurrence = series.recurrence;
        eventData.singleValueExtendedProperties = [{
          id: ALGA_RRULE_ID,
          value: event.recurrence!.join('\n')
        }];
      }

      // Add extended properties for tracking
      if (event.extendedProperties) {
        if (event.extendedProperties.private) {
          eventData.singleValueExtendedProperties = [
            ...(eventData.singleValueExtendedProperties || []),
            ...Object.entries(event.extendedProperties.private).map(([key, value]) => ({
              id: `String {66f5a359-4659-4830-9070-00047ec6ac6e} Name ${key}`,
              value
            }))
          ];
        }
      }

      const response = await this.httpClient.post(`${calendarBase}/events`, eventData);
      if (series?.exceptions.length) {
        const path = `${calendarBase}/events/${encodeURIComponent(response.data.id)}`;
        try {
          await this.removeSeriesExceptions(path, series.recurrence, series.exceptions);
        } catch (error) {
          await this.httpClient.delete(path).catch(() => this.log('warn', 'Could not remove incomplete Outlook series'));
          throw error;
        }
      }

      return this.mapMicrosoftEventToExternal(response.data);
    } catch (error) {
      throw this.handleError(error, 'createEvent');
    }
  }

  /**
   * Update an event in Microsoft Calendar
   */
  async updateEvent(eventId: string, event: Partial<ExternalCalendarEvent>): Promise<ExternalCalendarEvent> {
    try {
      await this.ensureValidToken();

      const calendarBase = this.getCalendarBasePath();
      const eventPath = `${calendarBase}/events/${encodeURIComponent(eventId)}`;
      const updateData: any = {};
      if (Object.prototype.hasOwnProperty.call(event, 'categories')) {
        const desiredCategories = event.categories?.length
          ? await this.ensureMasterCategories(event.categories)
          : [];
        const markerNamePropertyId = "String {66f5a359-4659-4830-9070-00047ec6ac6e} Name alga-calendar-marker-name";
        const current = await this.httpClient.get(eventPath, {
          params: {
            $select: 'categories,singleValueExtendedProperties',
            $expand: `singleValueExtendedProperties($filter=id eq '${markerNamePropertyId}')`,
          },
        });
        const ownedMarkerName = current.data.singleValueExtendedProperties?.find(
          (property: { id?: string }) => property.id?.toLowerCase() === markerNamePropertyId.toLowerCase(),
        )?.value;
        const ownedCategory = typeof ownedMarkerName === 'string' ? `Alga calendar: ${ownedMarkerName}` : undefined;
        const unrelated = (current.data.categories || []).filter((category: string) => category !== ownedCategory);
        updateData.categories = [...new Set([...unrelated, ...desiredCategories])];
      }

      if (event.title !== undefined) updateData.subject = event.title;
      if (event.description !== undefined) {
        updateData.body = {
          contentType: 'HTML',
          content: event.description || ''
        };
      }
      if (event.start !== undefined) {
        updateData.start = this.toGraphDateTime(event.start);
        updateData.isAllDay = !event.start.dateTime && !!event.start.date;
      }
      if (event.end !== undefined) updateData.end = this.toGraphDateTime(event.end);
      if (event.location !== undefined) {
        updateData.location = event.location ? {
          displayName: event.location
        } : undefined;
      }
      if (event.status !== undefined) {
        updateData.showAs = event.status === 'cancelled' ? 'free' : 'busy';
      }
      if (event.visibility !== undefined) {
        updateData.sensitivity = event.visibility === 'private' ? 'private' : 'normal';
      }

      if (event.attendees !== undefined) {
        updateData.attendees = event.attendees.map(attendee => ({
          emailAddress: {
            address: attendee.email,
            name: attendee.name
          },
          type: 'required',
          status: {
            response: attendee.responseStatus === 'accepted' ? 'accepted' :
                     attendee.responseStatus === 'declined' ? 'declined' :
                     attendee.responseStatus === 'tentative' ? 'tentative' : 'none'
          }
        }));
      }

      if (event.recurrence?.length) {
        const { data: current } = await this.httpClient.get(eventPath, { params: { $select: 'id,start,end,isAllDay,recurrence' } });
        const currentStart = this.fromGraphDateTime(current.start, current.isAllDay);
        const currentZone = toIanaTimeZone(current.recurrence?.range?.recurrenceTimeZone);
        const start = event.start ?? {
          ...currentStart,
          ...(currentStart.dateTime && currentZone ? {
            dateTime: parseCalendarDateTime(currentStart.dateTime, currentStart.timeZone).toISOString(),
            timeZone: currentZone,
          } : {}),
        };
        const lines = withNativeGraphWeekStart(event.recurrence, current.recurrence);
        const { recurrence, exceptions } = toGraphRecurrence(start, lines);
        const sameRecurrence = sameGraphRecurrence(current.recurrence, recurrence);
        if (sameRecurrence || currentZone === toIanaTimeZone(recurrence.range.recurrenceTimeZone)) {
          if (event.start && this.sameGraphStart(event.start, currentStart)) {
            delete updateData.start;
            delete updateData.isAllDay;
          }
          if (event.end && this.sameGraphStart(event.end, this.fromGraphDateTime(current.end, current.isAllDay))) {
            delete updateData.end;
          }
        }
        if (!sameRecurrence && exceptions.length) {
          // Apply the native rule before removing exceptions. A rule change
          // may regenerate instances, so resolve their IDs from the new rule.
          const timing = { recurrence, start: updateData.start, end: updateData.end, isAllDay: updateData.isAllDay };
          await this.httpClient.patch(eventPath, timing);
          delete updateData.start;
          delete updateData.end;
          delete updateData.isAllDay;
        } else if (!sameRecurrence) {
          updateData.recurrence = recurrence;
        }
        await this.removeSeriesExceptions(eventPath, recurrence, exceptions);
        updateData.singleValueExtendedProperties = [{
          id: ALGA_RRULE_ID,
          value: lines.join('\n')
        }];
      }

      if (event.extendedProperties?.private) {
        updateData.singleValueExtendedProperties = [
          ...(updateData.singleValueExtendedProperties || []),
          ...Object.entries(event.extendedProperties.private).map(([key, value]) => ({
            id: `String {66f5a359-4659-4830-9070-00047ec6ac6e} Name ${key}`,
            value
          }))
        ];
      }

      const response = await this.httpClient.patch(eventPath, updateData);

      return this.mapMicrosoftEventToExternal(response.data);
    } catch (error) {
      throw this.handleError(error, 'updateEvent');
    }
  }

  private sameGraphStart(a: ExternalCalendarEvent['start'], b: ExternalCalendarEvent['start']): boolean {
    if (a.dateTime && b.dateTime) {
      return parseCalendarDateTime(a.dateTime, a.timeZone).getTime() === parseCalendarDateTime(b.dateTime, b.timeZone).getTime();
    }
    return Boolean(a.date && a.date === b.date);
  }

  private async removeSeriesExceptions(
    eventPath: string,
    recurrence: GraphRecurrence,
    exceptions: ScheduleOccurrenceException[],
  ): Promise<void> {
    const instancePath = `${eventPath}/instances`;
    const eventCollection = eventPath.slice(0, eventPath.lastIndexOf('/'));
    const { type, interval } = recurrence.pattern;
    const timeZone = toIanaTimeZone(recurrence.range.recurrenceTimeZone) ?? 'UTC';
    // An exception can move within neighboring slots. Include that interval
    // and use originalStart to distinguish it from an unrelated occurrence.
    const days = type.endsWith('Yearly') ? 366 : type.endsWith('Monthly') ? 31 : type === 'weekly' ? 7 : 1;
    const radius = (days * interval + 1) * DAY_MS;
    for (const exception of exceptions) {
      const slot = new Date(exception.value);
      const params = {
        startDateTime: new Date(slot.getTime() - radius).toISOString(),
        endDateTime: new Date(slot.getTime() + radius).toISOString(),
        $select: 'id,originalStart',
      };
      try {
        let next: string | undefined = instancePath;
        while (next) {
          const response: { data: { value: { id: string; originalStart: string }[]; '@odata.nextLink'?: string } } =
            await this.httpClient.get(next, next === instancePath ? { params } : undefined);
          const instance = response.data.value.find(({ originalStart }) => exception.kind === 'instant'
            ? Date.parse(originalStart) === slot.getTime()
            : formatInTimeZone(new Date(originalStart), timeZone, 'yyyy-MM-dd') === exception.value);
          if (instance) {
            try {
              await this.httpClient.delete(`${eventCollection}/${encodeURIComponent(instance.id)}`);
            } catch (error) {
              if (!graphEventMissing(error)) throw error;
            }
            break;
          }
          next = response.data['@odata.nextLink'];
        }
      } catch (error) {
        // A failed instance request says nothing about whether the master
        // exists. Keep the mapping available for the next outbound sync.
        throw new Error(`Could not remove Outlook occurrence ${exception.value}`, { cause: error });
      }
    }
  }

  /**
   * Delete an event from Microsoft Calendar
   */
  async deleteEvent(eventId: string): Promise<void> {
    try {
      await this.ensureValidToken();

      const calendarBase = this.getCalendarBasePath();
      await this.httpClient.delete(`${calendarBase}/events/${eventId}`);

      this.log('info', `Deleted event ${eventId} from Microsoft Calendar`);
    } catch (error) {
      throw this.handleError(error, 'deleteEvent');
    }
  }

  /**
   * Get event details from Microsoft Calendar
   */
  async getEvent(eventId: string): Promise<ExternalCalendarEvent> {
    try {
      await this.ensureValidToken();

      const calendarBase = this.getCalendarBasePath();
      const response = await this.httpClient.get(`${calendarBase}/events/${eventId}`, {
        params: { '$select': EVENT_SELECT, '$expand': ALGA_PROPERTIES_EXPAND }
      });

      return this.mapMicrosoftEventToExternal(response.data);
    } catch (error: any) {
      // Handle 404 quietly - this is expected when events are deleted
      const status = error?.response?.status;
      const code = error?.response?.data?.error?.code;
      if (status === 404 || code === 'ErrorItemNotFound') {
        const notFoundError = new Error('Event not found');
        (notFoundError as any).status = 404;
        (notFoundError as any).code = 'ErrorItemNotFound';
        throw notFoundError;
      }
      throw this.handleError(error, 'getEvent');
    }
  }

  /**
   * List events in a date range
   */
  async listEvents(startDate: Date, endDate: Date): Promise<ExternalCalendarEvent[]> {
    try {
      await this.ensureValidToken();

      const calendarBase = this.getCalendarBasePath();
      const response = await this.httpClient.get(`${calendarBase}/events`, {
        params: {
          $filter: `start/dateTime ge '${startDate.toISOString()}' and end/dateTime le '${endDate.toISOString()}'`,
          $orderby: 'start/dateTime',
          $select: EVENT_SELECT,
          $expand: ALGA_PROPERTIES_EXPAND
        }
      });

      const events = response.data.value || [];
      return events.map((event: any) => this.mapMicrosoftEventToExternal(event));
    } catch (error) {
      throw this.handleError(error, 'listEvents');
    }
  }

  /**
   * Register webhook subscription for calendar change notifications
   */
  async registerWebhookSubscription(): Promise<void> {
    try {
      await this.ensureValidToken();

      const vendorConfig = this.config.provider_config || {};
      
      // Use dynamic URL resolution (checks ngrok file in development mode)
      const envWebhookBase = getWebhookBaseUrl([
        'CALENDAR_WEBHOOK_BASE_URL',
        'CALENDAR_MICROSOFT_WEBHOOK_BASE_URL',
        'MICROSOFT_CALENDAR_WEBHOOK_URL',
        'NGROK_URL',
        'PUBLIC_WEBHOOK_BASE_URL',
        'NEXT_PUBLIC_BASE_URL',
        'NEXTAUTH_URL'
      ]);

      let webhookUrl = vendorConfig.webhookNotificationUrl?.trim();
      if (webhookUrl && !/^https:\/\//i.test(webhookUrl) && envWebhookBase) {
        this.log('warn', 'Overriding non-HTTPS webhook URL from provider config using environment override.', {
          previousUrl: webhookUrl
        });
        webhookUrl = undefined;
      }

      if (!webhookUrl && envWebhookBase) {
        const cleanBase = envWebhookBase.trim().replace(/\/$/, '');
        webhookUrl = cleanBase.includes('/api/calendar/webhooks/')
          ? cleanBase
          : `${cleanBase}/api/calendar/webhooks/microsoft`;
      }

      if (!webhookUrl) {
        throw new Error(
          'No Microsoft calendar webhook URL configured. Set CALENDAR_WEBHOOK_BASE_URL (or similar) or persist webhookNotificationUrl in provider configuration.'
        );
      }

      if (!/^https:\/\//i.test(webhookUrl)) {
        throw new Error(
          `Invalid Microsoft calendar webhook URL "${webhookUrl}". Microsoft Graph requires an HTTPS endpoint that is externally accessible.`
        );
      }

      // Microsoft Graph limit for calendar subscriptions is 4230 minutes (~70.5 hours)
      // Use a safe window (e.g., 60 hours) to avoid 400 due to out-of-range expiration
      const expirationMs = 60 * 60 * 1000 * 60; // 60 hours in ms

      const calendarBase = this.getCalendarBasePath();
      const resource = `${calendarBase}/events`;

      const subscription = {
        changeType: 'created,updated,deleted',
        notificationUrl: webhookUrl,
        resource,
        expirationDateTime: new Date(Date.now() + expirationMs).toISOString(),
        clientState: vendorConfig.webhookVerificationToken || 'calendar-webhook-verification',
      };

      const maskedState = subscription.clientState
        ? `${String(subscription.clientState).slice(0, 4)}...(${String(subscription.clientState).length})`
        : 'none';
      this.log('info', 'Creating Microsoft calendar subscription', {
        notificationUrl: subscription.notificationUrl,
        resource: subscription.resource,
        expirationDateTime: subscription.expirationDateTime,
        clientState: maskedState,
      });

      const response = await this.httpClient.post('/subscriptions', subscription);
      
      // Update config with subscription ID
      const subscriptionId = response.data.id;
      const expiresAt = response.data.expirationDateTime;

      // Persist webhook details
      const db = await getAdminConnection();
      await tenantDb(db, this.config.tenant).table('microsoft_calendar_provider_config')
        .where('calendar_provider_id', this.config.id)
        .update({
          webhook_subscription_id: subscriptionId,
          webhook_expires_at: expiresAt,
          webhook_notification_url: webhookUrl,
          updated_at: db.fn.now()
        });

      this.log('info', 'Webhook subscription registered successfully', {
        subscriptionId,
        expiresAt
      });
    } catch (error) {
      const response = (error as any)?.response;
      if (response?.data) {
        console.error(
          '[MICROSOFT Calendar] Webhook registration error details:',
          JSON.stringify(response.data, null, 2)
        );
      } else if (response) {
        console.error('[MICROSOFT Calendar] Webhook registration error', {
          status: response.status,
          headers: response.headers,
        });
      }
      throw this.handleError(error, 'registerWebhookSubscription');
    }
  }

  /**
   * Renew webhook subscription
   */
  async renewWebhookSubscription(): Promise<void> {
    try {
      await this.ensureValidToken();

      const vendorConfig = this.config.provider_config || {};
      const subscriptionId = vendorConfig.webhookSubscriptionId;

      if (!subscriptionId) {
        throw new Error('No webhook subscription ID found');
      }

      // Microsoft Graph limit for calendar subscriptions is 4230 minutes (~70.5 hours)
      const expirationMs = 60 * 60 * 1000 * 60; // 60 hours in ms

      const response = await this.httpClient.patch(`/subscriptions/${subscriptionId}`, {
        expirationDateTime: new Date(Date.now() + expirationMs).toISOString()
      });

      const expiresAt = response.data.expirationDateTime;

      // Update stored expiration
      const db = await getAdminConnection();
      await tenantDb(db, this.config.tenant).table('microsoft_calendar_provider_config')
        .where('calendar_provider_id', this.config.id)
        .update({
          webhook_expires_at: expiresAt,
          updated_at: db.fn.now()
        });

      this.log('info', 'Webhook subscription renewed successfully', {
        subscriptionId,
        expiresAt
      });
    } catch (error) {
      throw this.handleError(error, 'renewWebhookSubscription');
    }
  }

  /**
   * Fetch incremental event changes via Microsoft Graph delta queries.
   */
  async fetchDeltaChanges(deltaLink?: string | null): Promise<{
    changes: Array<CalendarEventChange>;
    deltaLink?: string;
    resetRequired?: boolean;
  }> {
    await this.ensureValidToken();

    const changes: Array<CalendarEventChange> = [];
    // Real Graph has no /events/delta — event change tracking is served by
    // calendarView/delta over an explicit date window, and it returns expanded
    // occurrences rather than series masters. The window below bounds only the
    // initial round; every later round replays the stored @odata.deltaLink,
    // which carries the window inside its token.
    const DELTA_WINDOW_PAST_MS = 90 * 24 * 60 * 60 * 1000;
    const DELTA_WINDOW_FUTURE_MS = 365 * 24 * 60 * 60 * 1000;
    const initialUrl =
      '/me/calendarView/delta' +
      `?startDateTime=${encodeURIComponent(new Date(Date.now() - DELTA_WINDOW_PAST_MS).toISOString())}` +
      `&endDateTime=${encodeURIComponent(new Date(Date.now() + DELTA_WINDOW_FUTURE_MS).toISOString())}` +
      `&$select=${encodeURIComponent('id,subject,start,end,type,seriesMasterId,originalStart,isAllDay,lastModifiedDateTime')}`;
    // A stored delta link is attacker-influenceable data until proven otherwise: only the configured
    // Graph origin/path is ever requested; anything else forces a clean re-initialisation.
    if (deltaLink && !isTrustedGraphDeltaLink(deltaLink, this.baseUrl)) {
      return { changes, resetRequired: true };
    }
    let requestUrl: string | undefined = deltaLink ?? initialUrl;
    let nextDeltaLink: string | undefined;

    try {
      while (requestUrl) {
        const response: any = await this.httpClient.get(requestUrl);

        const items = response.data?.value || [];
        for (const item of items) {
          if (!item?.id) {
            continue;
          }
          const changeType: 'updated' | 'deleted' = item['@removed'] ? 'deleted' : 'updated';
          changes.push({
            id: item.id,
            changeType,
            ...(item.seriesMasterId ? { recurringEventId: item.seriesMasterId } : {}),
            ...(item.originalStart ? { originalStart: item.originalStart } : {}),
          });
        }

        const nextLink = response.data?.['@odata.nextLink'] || undefined;
        const returnedDeltaLink = response.data?.['@odata.deltaLink'];
        if (
          (nextLink && !isTrustedGraphDeltaLink(nextLink, this.baseUrl)) ||
          (returnedDeltaLink && !isTrustedGraphDeltaLink(returnedDeltaLink, this.baseUrl))
        ) {
          throw new Error('Refusing Microsoft Graph delta link outside the configured Graph origin');
        }
        requestUrl = nextLink;
        if (returnedDeltaLink) {
          nextDeltaLink = returnedDeltaLink;
        }
      }

      return {
        changes,
        deltaLink: nextDeltaLink ?? deltaLink ?? undefined
      };
    } catch (error) {
      if (this.isDeltaLinkInvalidError(error)) {
        return { changes, resetRequired: true };
      }
      throw this.handleError(error, 'fetchDeltaChanges');
    }
  }

  /**
   * Process webhook notification and return changed event IDs
   */
  async processWebhookNotification(payload: any): Promise<string[]> {
    try {
      const eventIds: string[] = [];

      // Microsoft Graph sends notifications in a 'value' array
      if (payload.value && Array.isArray(payload.value)) {
        for (const notification of payload.value) {
          if (notification.resourceData?.id) {
            eventIds.push(notification.resourceData.id);
          } else if (notification.resource) {
            // Extract event ID from resource URL
            const match = notification.resource.match(/\/events\/([^\/]+)/);
            if (match) {
              eventIds.push(match[1]);
            }
          }
        }
      }

      return eventIds;
    } catch (error) {
      throw this.handleError(error, 'processWebhookNotification');
    }
  }

  private isDeltaLinkInvalidError(error: any): boolean {
    const status = error?.response?.status || error?.code;
    if (status === 410) {
      return true;
    }

    const graphError = error?.response?.data?.error;
    const code = graphError?.code || graphError?.innerError?.code;
    if (typeof code === 'string' && code.toLowerCase().includes('syncstatenotfound')) {
      return true;
    }

    return false;
  }

  /**
   * Test connection to Microsoft Calendar
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {
    try {
      await this.ensureValidToken();
      
      // Try to get calendar metadata
      const calendarBase = this.getCalendarBasePath();
      await this.httpClient.get(calendarBase);

      return { success: true };
    } catch (error: any) {
      return {
        success: false,
        error: error.message || 'Failed to connect to Microsoft Calendar'
      };
    }
  }

  /**
   * Disconnect from Microsoft Calendar
   */
  async disconnect(): Promise<void> {
    // Microsoft Calendar doesn't require explicit disconnection
    this.log('info', 'Disconnected from Microsoft Calendar');
  }

  /**
   * Get list of available calendars for the authenticated user
   */
  async listCalendars(): Promise<Array<{ id: string; name: string; primary?: boolean }>> {
    try {
      await this.ensureValidToken();

      const response = await this.httpClient.get('/me/calendars');
      const calendars = response.data.value || [];

      return calendars.map((cal: any) => ({
        id: cal.id,
        name: cal.name || cal.id,
        primary: cal.isDefaultCalendar || false
      }));
    } catch (error) {
      throw this.handleError(error, 'listCalendars');
    }
  }

  getProviderStatusWarning(): string | undefined {
    return this.categoryConsentWarning;
  }

  private async ensureMasterCategories(categories: string[]): Promise<string[]> {
    const available: string[] = [];
    for (const displayName of categories) {
      try {
        const response = await this.httpClient.get('/me/outlook/masterCategories', {
          params: { '$filter': `displayName eq '${displayName.replace(/'/g, "''")}'` }
        });
        if ((response.data.value || []).some((category: any) => category.displayName?.toLowerCase() === displayName.toLowerCase())) { this.categoryConsentWarning = undefined; available.push(displayName); continue; }
        await this.httpClient.post('/me/outlook/masterCategories', { displayName, color: 'preset0' });
        this.categoryConsentWarning = undefined;
        available.push(displayName);
      } catch (error: any) {
        const status = error?.response?.status;
        const code = error?.response?.data?.error?.code;
        if (status === 403 && ['ErrorAccessDenied', 'Authorization_RequestDenied'].includes(code)) {
          const warning = `Outlook calendar categories are unavailable. Reconnect this Microsoft calendar and grant MailboxSettings.ReadWrite permission to show the owning Alga calendar as a category. Event notes will still show the calendar name.`;
          this.categoryConsentWarning = warning;
          this.config.error_message = warning;
          console.warn(`[MicrosoftCalendarAdapter] ${warning}`);
          try {
            const providerService = new CalendarProviderService();
            await providerService.updateProviderStatus(this.config.id, { status: 'connected', errorMessage: warning });
          } catch (statusError) {
            console.warn('[MicrosoftCalendarAdapter] Could not publish category consent warning to provider status', statusError);
          }
          continue;
        }
        throw error;
      }
    }
    return available;
  }

  /**
   * Map Microsoft Calendar event to ExternalCalendarEvent format
   */
  private mapMicrosoftEventToExternal(event: any): ExternalCalendarEvent {
    const privateProperties: Record<string, string> = {};
    for (const property of event.singleValueExtendedProperties || []) {
      const propertyId = String(property.id || '');
      const propertyName = propertyId.startsWith(ALGA_PROPERTY_PREFIX) ? propertyId.slice(ALGA_PROPERTY_PREFIX.length) : undefined;
      if (propertyName && property.value !== undefined) privateProperties[propertyName] = String(property.value);
    }

    // The Alga representation includes the exclusions, which Graph stores
    // on individual instances. Outlook-authored series may have no property.
    let recurrence: string[] | undefined;
    const algaRRULE = (event.singleValueExtendedProperties || []).find(
      (prop: any) => prop.id?.includes('AlgaRRULE')
    )?.value;
    if (typeof algaRRULE === 'string' && algaRRULE) {
      recurrence = withNativeGraphWeekStart(algaRRULE.split(/\r?\n/), event.recurrence);
    } else {
      const nativeRecurrence = event.recurrence ? graphRecurrenceToRRULE(event.recurrence) : null;
      if (nativeRecurrence) recurrence = [nativeRecurrence];
    }

    // Graph answers start/end in UTC (no Prefer: outlook.timezone header), so the
    // series' own zone has to come off the recurrence range or an Outlook series
    // anchored in local time would drift an hour across every DST boundary.
    const recurrenceTimeZone = toIanaTimeZone(event.recurrence?.range?.recurrenceTimeZone);

    const graphType = typeof event.type === 'string' ? event.type.toLowerCase() : undefined;
    const instanceType: ExternalCalendarEvent['instanceType'] =
      graphType === 'seriesmaster' ? 'master'
      : graphType === 'occurrence' ? 'occurrence'
      : graphType === 'exception' ? 'exception'
      : recurrence ? 'master'
      : 'single';
    const recurringEventId = event.seriesMasterId || undefined;

    return {
      id: event.id,
      provider: 'microsoft',
      title: event.subject || '',
      description: event.body?.content || '',
      categories: event.categories || [],
      start: this.fromGraphDateTime(event.start, event.isAllDay),
      end: this.fromGraphDateTime(event.end, event.isAllDay),
      location: event.location?.displayName || '',
      attendees: event.attendees?.map((a: any) => ({
        email: a.emailAddress?.address || '',
        name: a.emailAddress?.name,
        responseStatus: a.status?.response === 'accepted' ? 'accepted' :
                       a.status?.response === 'declined' ? 'declined' :
                       a.status?.response === 'tentative' ? 'tentative' : 'needsAction'
      })),
      recurrence,
      ...(recurringEventId ? { recurringEventId } : {}),
      ...(event.originalStart ? { originalStartTime: { dateTime: event.originalStart } } : {}),
      ...(recurrenceTimeZone ? { recurrenceTimeZone } : {}),
      instanceType,
      status: event.showAs === 'free' ? 'cancelled' : 'confirmed',
      htmlLink: event.webLink,
      created: event.createdDateTime,
      updated: event.lastModifiedDateTime,
      organizer: event.organizer ? {
        email: event.organizer.emailAddress?.address || '',
        name: event.organizer.emailAddress?.name
      } : undefined,
      visibility: event.sensitivity === 'private' ? 'private' : 'default',
      extendedProperties: Object.keys(privateProperties).length ? { private: privateProperties } : undefined
    };
  }

  private toGraphDateTime(value: ExternalCalendarEvent['start']) {
    const timeZone = value.timeZone || 'UTC';
    const dateTime = value.dateTime || `${value.date}T00:00:00`;
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateTime)) {
      return { dateTime, timeZone };
    }
    const instant = parseCalendarDateTime(dateTime, timeZone);
    const ianaZone = toIanaTimeZone(timeZone);
    if (ianaZone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: ianaZone });
        return {
          dateTime: formatInTimeZone(instant, ianaZone, "yyyy-MM-dd'T'HH:mm:ss.SSSXXX"),
          timeZone,
        };
      } catch {
        // Fall through to UTC when timeZone is not a valid IANA time zone.
      }
    }
    return { dateTime: instant.toISOString(), timeZone: 'UTC' };
  }

  private fromGraphDateTime(value: any, isAllDay: boolean) {
    // Preserve calendar dates and the exclusive end; converting midnight to a
    // JS instant here would introduce timezone shifts on subsequent edits.
    return isAllDay
      ? { date: value?.dateTime?.slice(0, 10), timeZone: value?.timeZone }
      : { dateTime: value?.dateTime, timeZone: value?.timeZone };
  }
}
