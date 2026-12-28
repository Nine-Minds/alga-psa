'use server';

import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import {
  ITimeSlot,
  IAvailableDate,
  IAvailabilitySetting
} from '@alga-psa/types';
import { Knex } from 'knex';
import { formatInTimeZone } from 'date-fns-tz';

/**
 * AvailabilityService
 * Handles all time slot calculation and availability checking logic for appointment scheduling
 */

type AvailabilityHoursRow = {
  user_id: string;
  start_time: string;
  end_time: string;
  buffer_before_minutes: number | null;
  buffer_after_minutes: number | null;
  setting_type?: string;
  day_of_week?: number;
  is_available?: boolean;
};

/**
 * Convert a local time in a given IANA timezone to a UTC Date.
 * E.g. "09:00 in America/New_York" → 14:00 UTC (during EST).
 */
function zonedTimeToUtc(
  dateStr: string,
  hour: number,
  minute: number,
  timezone: string
): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Create a UTC date using the target hour/minute
  const targetAsUtcMs = Date.UTC(y, m - 1, d, hour, minute, 0, 0);
  const guessDate = new Date(targetAsUtcMs);

  // Determine what local time this UTC instant corresponds to in the target timezone
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  }).formatToParts(guessDate);

  const lY = parseInt(parts.find(p => p.type === 'year')!.value);
  const lM = parseInt(parts.find(p => p.type === 'month')!.value);
  const lD = parseInt(parts.find(p => p.type === 'day')!.value);
  const lH = parseInt(parts.find(p => p.type === 'hour')!.value) % 24;
  const lMin = parseInt(parts.find(p => p.type === 'minute')!.value);

  const localAsUtcMs = Date.UTC(lY, lM - 1, lD, lH, lMin, 0, 0);
  const offsetMs = localAsUtcMs - targetAsUtcMs;

  // Subtract the offset: if TZ is UTC-5, offset is -5h, so we add 5h to get correct UTC
  return new Date(targetAsUtcMs - offsetMs);
}

/**
 * Look up the tenant's configured IANA timezone from tenant_settings.settings.timezone.
 * Returns null if not set, so callers can fall back to UTC.
 */
async function getTenantTimezone(knex: Knex, tenantId: string): Promise<string | null> {
  const row = await tenantDb(knex, tenantId).table('tenant_settings')
    .select('settings')
    .first();
  const tz = row?.settings?.timezone;
  return typeof tz === 'string' && tz.length > 0 ? tz : null;
}

/**
 * Get available time slots for a specific date
 * @param tenantId - Tenant identifier
 * @param date - Target date in YYYY-MM-DD format
 * @param serviceId - Service being scheduled
 * @param duration - Appointment duration in minutes
 * @param userId - Optional specific user to check availability for
 * @param userTimezone - Optional IANA timezone of the requester (used only for minimum-notice calculation; slot windows are anchored to the tenant's timezone)
 * @returns Array of available time slots
 */
export async function getAvailableTimeSlots(
  tenantId: string,
  date: string,
  serviceId: string,
  duration: number,
  userId?: string,
  userTimezone?: string
): Promise<ITimeSlot[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const scopedDb = tenantDb(knex, tenantId);
    const tenantTimezone = await getTenantTimezone(knex, tenantId);

    // Validate date is not in the past and within booking window. "Today" is
    // evaluated in the requester's timezone (fallback tenant tz, then UTC) so
    // same-day requests from users west of UTC aren't dropped after 00:00 UTC.
    const [year, month, day] = date.split('-').map(Number);
    const targetDate = new Date(Date.UTC(year, month - 1, day));
    let todayLocal: string;
    try {
      todayLocal = formatInTimeZone(new Date(), userTimezone || tenantTimezone || 'UTC', 'yyyy-MM-dd');
    } catch {
      todayLocal = new Date().toISOString().split('T')[0];
    }

    if (date < todayLocal) {
      return [];
    }

    // Get service rules to check advance booking limits
    const serviceSettings = await getServiceSettings(knex, tenantId, serviceId);

    // Store minimum notice hours for filtering individual slots later
    let minNoticeHours = 24; // default

    if (serviceSettings) {
      // A service_rules row marked unavailable disables booking outright.
      if (serviceSettings.is_available === false) {
        return [];
      }

      const maxAdvanceDays = serviceSettings.advance_booking_days ?? 90;
      const maxDate = new Date();
      maxDate.setDate(maxDate.getDate() + maxAdvanceDays);

      if (targetDate > maxDate) {
        return [];
      }

      minNoticeHours = serviceSettings.minimum_notice_hours ?? 24;
    }

    // UTC midnight represents the requested calendar date independently of the server timezone.
    const dayOfWeek = targetDate.getUTCDay();

    // Check for company-wide exceptions first (user_id is NULL)
    const companyWideException = await scopedDb.table('availability_exceptions')
      .where({
        date: date
      })
      .whereNull('user_id')
      .first();

    // If there's a company-wide "not available" exception, return empty
    if (companyWideException && !companyWideException.is_available) {
      return [];
    }

    // Determine which users to check
    let userIds: string[] = [];
    if (userId) {
      // Check if the specific user has availability for this day of week
      const userHasAvailability = await scopedDb.table('availability_settings')
        .where({
          setting_type: 'user_hours',
          user_id: userId,
          day_of_week: dayOfWeek,
          is_available: true
        })
        .first();

      // Or check if user has an availability exception for this specific date
      const userHasException = await scopedDb.table('availability_exceptions')
        .where({
          user_id: userId,
          date: date,
          is_available: true
        })
        .first();

      // Only include the user if they have availability for this day or an exception
      if (userHasAvailability || userHasException) {
        userIds = [userId];
      }
    } else {
      // Get all users with availability settings for this day
      const usersWithSettings = await scopedDb.table('availability_settings')
        .where({
          setting_type: 'user_hours',
          day_of_week: dayOfWeek,
          is_available: true
        })
        .whereNotNull('user_id')
        .select('user_id')
        .distinct();

      userIds = usersWithSettings.map((row: any) => row.user_id);

      // Also check for user-specific exceptions that make them available on this date
      // (even if they don't normally work this day of week)
      const availableExceptions = await scopedDb.table('availability_exceptions')
        .where({
          date: date,
          is_available: true
        })
        .whereNotNull('user_id')
        .select('user_id')
        .distinct();

      // Add users from exceptions who might not be in the regular working hours
      availableExceptions.forEach((ex: any) => {
        if (!userIds.includes(ex.user_id)) {
          userIds.push(ex.user_id);
        }
      });
    }

    if (userIds.length === 0) {
      return [];
    }

    // Check for user-specific availability exceptions
    const userExceptions = await scopedDb.table('availability_exceptions')
      .where({
        date: date
      })
      .whereIn('user_id', userIds)
      .whereNotNull('user_id')
      .select('user_id', 'is_available');

    const unavailableUsers = userExceptions
      .filter((ex: any) => !ex.is_available)
      .map((ex: any) => ex.user_id);

    // Users who have availability exceptions making them available
    const exceptionAvailableUsers = userExceptions
      .filter((ex: any) => ex.is_available)
      .map((ex: any) => ex.user_id);

    // Remove unavailable users
    userIds = userIds.filter(id => !unavailableUsers.includes(id));

    if (userIds.length === 0) {
      return [];
    }

    let workingHours: AvailabilityHoursRow[] = await scopedDb.table<AvailabilityHoursRow>('availability_settings')
      .where({
        setting_type: 'user_hours',
        day_of_week: dayOfWeek,
        is_available: true
      })
      .whereIn('user_id', userIds)
      .select('user_id', 'start_time', 'end_time', 'buffer_before_minutes', 'buffer_after_minutes');

    // For users with exceptions making them available but no regular hours for this day,
    // try to find their hours from any other day as a template
    const usersWithoutHours = userIds.filter(
      uid => !workingHours.find((wh: any) => wh.user_id === uid) && exceptionAvailableUsers.includes(uid)
    );

    if (usersWithoutHours.length > 0) {
      const alternateHours = await scopedDb.table('availability_settings')
        .where({
          setting_type: 'user_hours',
          is_available: true
        })
        .whereIn('user_id', usersWithoutHours)
        .whereNotNull('start_time')
        .whereNotNull('end_time')
        .select('user_id', 'start_time', 'end_time', 'buffer_before_minutes', 'buffer_after_minutes')
        .groupBy('user_id', 'start_time', 'end_time', 'buffer_before_minutes', 'buffer_after_minutes')
        .limit(usersWithoutHours.length);

      // Add these alternate hours to the working hours array
      workingHours = [...workingHours, ...alternateHours];
    }

    // Keep working hours aligned with the currently active user list
    const activeUserSet = new Set(userIds);
    workingHours = workingHours.filter(wh => activeUserSet.has(wh.user_id));

    // Get existing schedule entries for the date (using UTC for consistency)
    const [yearForQuery, monthForQuery, dayForQuery] = date.split('-').map(Number);
    const startOfDay = new Date(Date.UTC(yearForQuery, monthForQuery - 1, dayForQuery, 0, 0, 0, 0));
    const endOfDay = new Date(Date.UTC(yearForQuery, monthForQuery - 1, dayForQuery, 23, 59, 59, 999));

    const scheduleEntries = await scopedDb.table('schedule_entries')
      .whereBetween('scheduled_start', [startOfDay.toISOString(), endOfDay.toISOString()])
      .select('entry_id', 'scheduled_start', 'scheduled_end');

    // Get assignees for schedule entries
    const entryIds = scheduleEntries.map((e: any) => e.entry_id);
    const assignees = entryIds.length > 0
      ? await scopedDb.table('schedule_entry_assignees')
          .whereIn('entry_id', entryIds)
          .whereIn('user_id', userIds)
          .select('entry_id', 'user_id')
      : [];

    // Build a map of entry_id to user_ids
    const entryAssigneeMap = new Map<string, string[]>();
    assignees.forEach((a: any) => {
      if (!entryAssigneeMap.has(a.entry_id)) {
        entryAssigneeMap.set(a.entry_id, []);
      }
      entryAssigneeMap.get(a.entry_id)!.push(a.user_id);
    });

    // Check max appointments per day
    const appointmentCountsQuery = scopedDb.table('schedule_entries as se');
    scopedDb.tenantJoin(appointmentCountsQuery, 'schedule_entry_assignees as sea', 'se.entry_id', 'sea.entry_id');
    const appointmentCounts = await appointmentCountsQuery
      .whereBetween('se.scheduled_start', [startOfDay.toISOString(), endOfDay.toISOString()])
      .whereIn('sea.user_id', userIds)
      .groupBy('sea.user_id')
      .select('sea.user_id')
      .count('se.entry_id as count');

    const appointmentCountMap = new Map<string, number>();
    appointmentCounts.forEach((row: any) => {
      appointmentCountMap.set(row.user_id, parseInt(row.count));
    });

    // Get max appointments settings
    const maxAppointmentSettings = await scopedDb.table('availability_settings')
      .where({
        setting_type: 'user_hours',
        day_of_week: dayOfWeek
      })
      .whereIn('user_id', userIds)
      .whereNotNull('max_appointments_per_day')
      .select('user_id', 'max_appointments_per_day');

    const maxAppointmentsMap = new Map<string, number>();
    maxAppointmentSettings.forEach((s: any) => {
      maxAppointmentsMap.set(s.user_id, s.max_appointments_per_day);
    });

    // Filter out users who have reached their daily limit
    userIds = userIds.filter(uid => {
      const maxAppts = maxAppointmentsMap.get(uid);
      if (!maxAppts) return true;
      const currentCount = appointmentCountMap.get(uid) || 0;
      return currentCount < maxAppts;
    });

    if (userIds.length === 0) {
      return [];
    }

    // Sync working hours with the filtered users
    const filteredUserSet = new Set(userIds);
    workingHours = workingHours.filter(wh => filteredUserSet.has(wh.user_id));

    // Generate time slots
    const slots: ITimeSlot[] = [];
    const slotInterval = duration <= 30 ? duration : 30;

    for (const userHours of workingHours) {
      if (!userHours.start_time || !userHours.end_time) continue;

      const [startHour, startMinute] = userHours.start_time.split(':').map(Number);
      const [endHour, endMinute] = userHours.end_time.split(':').map(Number);

      // Working hours are stored as wall-clock times in the tenant's local business timezone.
      // Convert to UTC using the TENANT timezone — not the requester's — so the same
      // company availability window resolves to the same UTC instants regardless of who is viewing.
      const tz = tenantTimezone || 'UTC';
      let currentSlotTime = zonedTimeToUtc(date, startHour, startMinute, tz);
      const endTime = zonedTimeToUtc(date, endHour, endMinute, tz);

      while (currentSlotTime < endTime) {
        const slotEnd = new Date(currentSlotTime);
        slotEnd.setMinutes(slotEnd.getMinutes() + duration);

        // Check if slot end time is within working hours
        if (slotEnd <= endTime) {
          // Check for conflicts with existing schedule entries
          const hasConflict = scheduleEntries.some((entry: any) => {
            const entryStart = new Date(entry.scheduled_start);
            const entryEnd = new Date(entry.scheduled_end);

            // Check if this user is assigned to the entry
            const assignedUsers = entryAssigneeMap.get(entry.entry_id) || [];
            if (!assignedUsers.includes(userHours.user_id)) {
              return false;
            }

            // Apply buffer times
            const bufferBefore = userHours.buffer_before_minutes || 0;
            const bufferAfter = userHours.buffer_after_minutes || 0;

            const bufferedStart = new Date(entryStart);
            bufferedStart.setMinutes(bufferedStart.getMinutes() - bufferBefore);

            const bufferedEnd = new Date(entryEnd);
            bufferedEnd.setMinutes(bufferedEnd.getMinutes() + bufferAfter);

            // Check for overlap
            return (currentSlotTime < bufferedEnd && slotEnd > bufferedStart);
          });

          if (!hasConflict) {
            // Check if this slot already exists
            const existingSlot = slots.find(s =>
              s.start_time === currentSlotTime.toISOString() &&
              s.end_time === slotEnd.toISOString()
            );

            if (existingSlot) {
              // Add user to existing slot
              if (!existingSlot.available_users.includes(userHours.user_id)) {
                existingSlot.available_users.push(userHours.user_id);
              }
            } else {
              // Create new slot
              slots.push({
                start_time: currentSlotTime.toISOString(),
                end_time: slotEnd.toISOString(),
                available_users: [userHours.user_id],
                is_available: true
              });
            }
          }
        }

        // Move to next slot
        currentSlotTime.setMinutes(currentSlotTime.getMinutes() + slotInterval);
      }
    }

    // Filter out slots that don't meet minimum notice hours
    // Calculate minimum booking time in the user's timezone (or UTC if not provided)
    let minBookingTime: Date;

    if (userTimezone) {
      // Get current time in user's timezone
      const nowInUserTZ = new Date().toLocaleString('en-US', { timeZone: userTimezone });
      minBookingTime = new Date(nowInUserTZ);
      minBookingTime.setHours(minBookingTime.getHours() + minNoticeHours);
    } else {
      // Fallback to UTC if no timezone provided
      minBookingTime = new Date();
      minBookingTime.setHours(minBookingTime.getHours() + minNoticeHours);
    }

    const availableSlots = slots.filter(slot => {
      const slotStart = new Date(slot.start_time);
      return slotStart >= minBookingTime;
    });

    // Sort slots by start time
    availableSlots.sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());

    return availableSlots;
  });
}

/**
 * Check if a specific time slot is available
 * @param tenantId - Tenant identifier
 * @param startTime - Start time as ISO string
 * @param duration - Duration in minutes
 * @param userId - Optional specific user to check
 * @returns True if slot is available
 */
export async function isSlotAvailable(
  tenantId: string,
  startTime: string,
  duration: number,
  userId?: string,
  userTimezone?: string
): Promise<boolean> {
  // userTimezone is retained for API compatibility but unused here; tenant
  // timezone is authoritative for resolving working-hour windows.
  void userTimezone;
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const scopedDb = tenantDb(knex, tenantId);
    const tenantTimezone = await getTenantTimezone(knex, tenantId);

    const start = new Date(startTime);
    const end = new Date(start);
    end.setMinutes(end.getMinutes() + duration);

    const tz = tenantTimezone || 'UTC';
    const date = formatInTimeZone(start, tz, 'yyyy-MM-dd');
    const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();

    // Check for company-wide exceptions first
    const companyWideException = await scopedDb.table('availability_exceptions')
      .where({
        date: date
      })
      .whereNull('user_id')
      .first();

    // If there's a company-wide "not available" exception, return false
    if (companyWideException && !companyWideException.is_available) {
      return false;
    }

    // Build user query
    let userQuery = scopedDb.table('availability_settings')
      .where({
        setting_type: 'user_hours',
        day_of_week: dayOfWeek,
        is_available: true
      })
      .whereNotNull('user_id')
      .select('user_id', 'start_time', 'end_time', 'buffer_before_minutes', 'buffer_after_minutes');

    if (userId) {
      userQuery = userQuery.where({ user_id: userId });
    }

    const workingHours: AvailabilityHoursRow[] = await userQuery as AvailabilityHoursRow[];

    // Check for user-specific availability exceptions
    const userIds = workingHours.map((wh: any) => wh.user_id);
    const exceptions = await scopedDb.table('availability_exceptions')
      .where({
        date: date
      })
      .whereIn('user_id', userIds)
      .whereNotNull('user_id')
      .select('user_id', 'is_available');

    const unavailableUsers = exceptions
      .filter((ex: any) => !ex.is_available)
      .map((ex: any) => ex.user_id);

    // Check if there are exception-available users for this date
    const exceptionAvailableUsers = await scopedDb.table('availability_exceptions')
      .where({
        date: date,
        is_available: true
      })
      .whereNotNull('user_id')
      .select('user_id');

    // If checking a specific user with an available exception, that takes priority
    if (userId && exceptionAvailableUsers.some((ex: any) => ex.user_id === userId)) {
      // User has an exception making them available - allow the check to proceed
      if (workingHours.length === 0) {
        // Get hours from another day as template
        const alternateHours = await scopedDb.table<AvailabilityHoursRow>('availability_settings')
          .where({
            setting_type: 'user_hours',
            user_id: userId,
            is_available: true
          })
          .whereNotNull('start_time')
          .whereNotNull('end_time')
          .select('user_id', 'start_time', 'end_time', 'buffer_before_minutes', 'buffer_after_minutes')
          .first();

        if (alternateHours) {
          workingHours.push(alternateHours);
        }
      }
    }

    if (workingHours.length === 0) {
      return false;
    }

    // Check if at least one user is available during this time
    for (const userHours of workingHours) {
      if (unavailableUsers.includes(userHours.user_id)) {
        continue;
      }

      if (!userHours.start_time || !userHours.end_time) {
        continue;
      }

      // Check if slot is within working hours (convert local business hours to UTC).
      // Anchor the window to the tenant's timezone, not the requester's.
      const [whStartHour, whStartMinute] = userHours.start_time.split(':').map(Number);
      const [whEndHour, whEndMinute] = userHours.end_time.split(':').map(Number);

      const whStart = zonedTimeToUtc(date, whStartHour, whStartMinute, tz);
      const whEnd = zonedTimeToUtc(date, whEndHour, whEndMinute, tz);

      if (start < whStart || end > whEnd) {
        continue;
      }

      // Check for schedule conflicts
      const conflictsQuery = scopedDb.table('schedule_entries as se')
        .where({
          'sea.user_id': userHours.user_id
        });
      scopedDb.tenantJoin(conflictsQuery, 'schedule_entry_assignees as sea', 'se.entry_id', 'sea.entry_id');
      const conflicts = await conflictsQuery
        .where(function() {
          this.where('se.scheduled_start', '<', end.toISOString())
              .andWhere('se.scheduled_end', '>', start.toISOString());
        })
        .select('se.entry_id');

      if (conflicts.length === 0) {
        return true;
      }
    }

    return false;
  });
}

/**
 * Get available dates within a date range
 * @param tenantId - Tenant identifier
 * @param serviceId - Service being scheduled
 * @param startDate - Start of range (YYYY-MM-DD)
 * @param endDate - End of range (YYYY-MM-DD)
 * @param userId - Optional specific user
 * @param userTimezone - Optional IANA timezone (e.g., 'America/New_York') for calculating minimum notice
 * @returns Array of dates with availability info
 */
export async function getAvailableDates(
  tenantId: string,
  serviceId: string,
  startDate: string,
  endDate: string,
  userId?: string,
  userTimezone?: string
): Promise<IAvailableDate[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();

    // Parse dates in UTC to avoid timezone issues
    const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
    const start = new Date(Date.UTC(startYear, startMonth - 1, startDay));

    const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
    const end = new Date(Date.UTC(endYear, endMonth - 1, endDay));

    const results: IAvailableDate[] = [];

    // Get service settings for default duration
    const serviceSettings = await getServiceSettings(knex, tenantId, serviceId);
    const defaultDuration = 60; // Default 1 hour if not specified

    // Iterate through each date in the range
    let currentDate = new Date(start);
    while (currentDate <= end) {
      // Format date in UTC to ensure consistency
      const dateStr = currentDate.toISOString().split('T')[0];

      // Get available slots for this date
      const slots = await getAvailableTimeSlots(
        tenantId,
        dateStr,
        serviceId,
        defaultDuration,
        userId,
        userTimezone
      );

      const hasAvailability = slots.length > 0;

      results.push({
        date: dateStr,
        has_availability: hasAvailability,
        slot_count: slots.length
      });

      // Move to next day (increment UTC date)
      currentDate.setUTCDate(currentDate.getUTCDate() + 1);
    }

    return results;
  });
}

/**
 * Get services available to a client based on active contracts
 * @param tenantId - Tenant identifier
 * @param clientId - Client identifier
 * @returns Array of services with details
 */
export async function getAvailableServicesForClient(
  tenantId: string,
  clientId: string
): Promise<any[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const scopedDb = tenantDb(knex, tenantId);

    // Get active contracts for the client
    const today = new Date().toISOString().split('T')[0];

    // First get the contract_id from client_contracts
    const clientContracts = await scopedDb.table('client_contracts')
      .where({
        client_id: clientId,
        is_active: true
      })
      .where('start_date', '<=', today)
      .where(function() {
        this.whereNull('end_date')
            .orWhere('end_date', '>=', today);
      })
      .select('contract_id');

    if (clientContracts.length === 0) {
      return [];
    }

    const contractIds = clientContracts.map(c => c.contract_id);

    // Now get services from the contract lines (contract_lines contains contract_id directly)
    const servicesQuery = scopedDb.table('contract_lines as cl')
      .whereIn('cl.contract_id', contractIds)
      .where('cl.is_active', true)
      .select(
        'sc.service_id',
        'sc.service_name',
        'sc.description as service_description',
        'st.name as service_type',
        'sc.billing_method as billing_mode',
        'sc.item_kind',
        'sc.default_rate',
        'sc.unit_of_measure'
      )
      .distinct();
    scopedDb.tenantJoin(servicesQuery, 'contract_line_services as cls', 'cl.contract_line_id', 'cls.contract_line_id');
    scopedDb.tenantJoin(servicesQuery, 'service_catalog as sc', 'cls.service_id', 'sc.service_id');
    scopedDb.tenantJoin(servicesQuery, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
    const services = await servicesQuery;

    return services;
  });
}

/**
 * Get services that allow public booking without contracts
 * @param tenantId - Tenant identifier
 * @returns Array of public bookable services
 */
export async function getServicesForPublicBooking(
  tenantId: string
): Promise<any[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const scopedDb = tenantDb(knex, tenantId);

    const servicesQuery = scopedDb.table('availability_settings as avs')
      .where({
        'avs.setting_type': 'service_rules',
        'avs.allow_without_contract': true
      })
      .select(
        'sc.service_id',
        'sc.service_name',
        'sc.description as service_description',
        'st.name as service_type',
        'sc.billing_method as billing_mode',
        'sc.item_kind',
        'sc.default_rate',
        'sc.unit_of_measure',
        'avs.config_json'
      )
      .distinct();
    scopedDb.tenantJoin(servicesQuery, 'service_catalog as sc', 'avs.service_id', 'sc.service_id');
    scopedDb.tenantJoin(servicesQuery, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
    const services = await servicesQuery;

    return services;
  });
}

export interface PortalBookingConfig {
  /** Only list services the MSP configured under Service Rules, never contract-derived ones. */
  hideContractServices: boolean;
  /** Service preselected for the client so booking needs no service choice. */
  defaultServiceId: string | null;
  /** Let clients see a service's price while booking. Opt-out, so it stays on by default. */
  showServiceRates: boolean;
}

/**
 * Read the tenant-wide portal booking curation set by the MSP in the
 * Service Rules tab of Availability Settings (stored on the general_settings
 * row, which is tenant-wide rather than per-service).
 */
export async function getPortalBookingConfig(
  tenantId: string
): Promise<PortalBookingConfig> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const setting = await tenantDb(knex, tenantId).table('availability_settings')
      .where({ setting_type: 'general_settings' })
      .select('config_json')
      .first();

    const config = (setting?.config_json ?? {}) as Record<string, any>;
    const defaultServiceId = config.default_portal_service_id;

    return {
      hideContractServices: config.hide_contract_services === true,
      defaultServiceId: typeof defaultServiceId === 'string' && defaultServiceId.trim() !== ''
        ? defaultServiceId
        : null,
      showServiceRates: config.show_service_rates !== false,
    };
  });
}

/**
 * Helper: Get service-specific availability settings
 */
async function getServiceSettings(
  knex: Knex,
  tenantId: string,
  serviceId: string
): Promise<IAvailabilitySetting | null> {
  const setting = await tenantDb(knex, tenantId).table('availability_settings')
    .where({
      setting_type: 'service_rules',
      service_id: serviceId
    })
    .first();

  return (setting as IAvailabilitySetting | undefined) || null;
}
