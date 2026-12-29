import { z } from 'zod';
import { ControlError, type ControlRegistry } from '@alga-psa/emulator-host';
import type { MsGraphCore } from './core';
import {
  deliverCallRecordNotifications,
  deliverCalendarNotifications,
  deliverInboundBotActivity,
  deliverMeetingArtifactNotifications,
  deliverNotifications,
} from './notifier';
import { TeamsAppPackageError } from './teamsAppPackage';

const directoryUserParams = {
  id: z.string().optional(),
  displayName: z.string().optional(),
  givenName: z.string().nullable().optional(),
  surname: z.string().nullable().optional(),
  mail: z.string().nullable().optional(),
  userPrincipalName: z.string().optional(),
  accountEnabled: z.boolean().optional(),
  jobTitle: z.string().nullable().optional(),
  mobilePhone: z.string().nullable().optional(),
  businessPhones: z.array(z.string()).optional(),
  userType: z.enum(['Member', 'Guest']).optional(),
  externalUserState: z.string().nullable().optional(),
};

export function register(reg: ControlRegistry, core: MsGraphCore): void {
  reg.seeder({
    name: 'mailbox-folder-permission',
    description: 'Set delegated mailbox access for an OAuth client, with full access or specific folder ids/well-known names',
    params: z.object({ mailbox: z.string(), delegate: z.string(), fullAccess: z.boolean().default(false), folders: z.array(z.string()).default([]) }),
    run: ({ mailbox, delegate, fullAccess, folders }) => {
      core.setMailboxFolderPermissions(mailbox, delegate, { fullAccess, folders });
      return { mailbox, delegate, fullAccess, folders };
    },
  });
  reg.seeder({
    name: 'directory-group',
    description: 'Add an Entra group and its membership for read-only access diagnostics',
    params: z.object({ id: z.string(), displayName: z.string(),
      securityEnabled: z.boolean().default(true), memberIds: z.array(z.string()).default([]) }),
    run: (group) => { core.directoryGroups.set(group.id, group); return group; },
  });
  reg.action({
    name: 'deliver-message',
    description: 'Redeliver an existing mailbox message notification and report each callback outcome without creating another message',
    params: z.object({ messageId: z.string() }),
    run: async ({ messageId }) => {
      const message = core.getMessage(messageId);
      return { message, deliveries: await deliverNotifications(core, message, core.env) };
    },
  });
  reg.action({
    name: 'calendar-change',
    description: 'Create, update or delete a vendor calendar event and deliver matching change notifications',
    params: z.object({
      changeType: z.enum(['created', 'updated', 'deleted']),
      eventId: z.string().optional(),
      organizerUserId: z.string().default('emulated-user'),
      event: z.record(z.string(), z.unknown()).default({}),
    }),
    run: async ({ changeType, eventId, organizerUserId, event: input }) => {
      if (changeType !== 'created' && !eventId) throw new Error('eventId is required for updates and deletions');
      const event = changeType === 'created' ? core.createCalendarEvent(organizerUserId, input)
        : changeType === 'updated' ? core.updateCalendarEvent(eventId!, input) : core.getCalendarEvent(eventId!);
      if (changeType === 'deleted') core.deleteCalendarEvent(event.id);
      const deliveries = await deliverCalendarNotifications(core, event, changeType, core.env);
      return { event, deliveries };
    },
  });
  reg.seeder({
    name: 'calendar-occurrence',
    description: 'Cancel or override one occurrence of a recurring series, as Outlook does for a single instance',
    params: z.object({
      action: z.enum(['cancel', 'override']),
      seriesMasterId: z.string(),
      originalStart: z.string(),
      event: z.record(z.string(), z.unknown()).default({}),
    }),
    run: async ({ action, seriesMasterId, originalStart, event: input }) => {
      if (action === 'cancel') core.cancelCalendarOccurrence(seriesMasterId, originalStart);
      else core.overrideCalendarOccurrence(seriesMasterId, originalStart, input);
      const master = core.getCalendarEvent(seriesMasterId);
      const deliveries = await deliverCalendarNotifications(core, master, 'updated', core.env);
      return { master, deliveries };
    },
  });
  reg.seeder({
    name: 'client',
    description:
      'Register an OAuth client id/secret pair, optionally with the admin-consented application permissions its app-only tokens carry in "roles"',
    params: z.object({
      clientId: z.string(),
      clientSecret: z.string(),
      appRoles: z.array(z.string()).optional(),
      displayName: z.string().optional(),
      signInAudience: z.enum(['AzureADMyOrg', 'AzureADMultipleOrgs', 'AzureADandPersonalMicrosoftAccount']).optional(),
      homeTenantId: z.string().optional(),
      redirectUris: z.array(z.string()).optional(),
      servicePrincipalTenants: z.array(z.string()).optional(),
    }),
    run: ({ clientId, clientSecret, appRoles, ...tenancy }) => {
      core.registerClient(clientId, clientSecret, appRoles ?? [], tenancy);
      return { clientId, appRoles: appRoles ?? [], ...tenancy };
    },
  });

  reg.seeder({
    name: 'message',
    description: 'Add a mailbox message and push change notifications to live subscriptions',
    params: z.object({
      id: z.string().optional(),
      subject: z.string().optional(),
      body: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      receivedDateTime: z.string().optional(),
      authenticationResults: z.string().regex(/^[^\r\n]*$/).optional(),
    }),
    run: async (input) => {
      const message = core.addMessage(input);
      await deliverNotifications(core, message, core.env);
      return message;
    },
  });

  reg.seeder({
    name: 'organization',
    description: 'Add an Entra organization returned by Graph /organization',
    params: z.object({
      id: z.string().optional(),
      displayName: z.string().optional(),
      primaryDomain: z.string().optional(),
    }),
    run: (input) => core.addOrganization(input),
  });

  reg.seeder({
    name: 'directory-user',
    description: 'Add an Entra directory user returned by Graph /users',
    params: z.object(directoryUserParams),
    run: (input) => core.addDirectoryUser(input),
  });

  reg.seeder({
    name: 'signed-in-user',
    description:
      'Set the identity Graph /me reports for the signed-in account. Seed mail and userPrincipalName apart to emulate the Entra account whose mail is an .onmicrosoft.com address while the app login is a vanity domain',
    params: z.object({
      id: z.string().optional(),
      mail: z.string().optional(),
      userPrincipalName: z.string().optional(),
      displayName: z.string().optional(),
      tenantId: z.string().optional(),
    }),
    run: (input) => core.setSignedInUser(input),
  });

  reg.seeder({
    name: 'teams-user',
    description:
      'Add a Teams-addressable directory user (userType "Guest" seeds an external/guest identity) and return the bot identity fields to feed into "bot-activity"',
    params: z.object(directoryUserParams),
    run: (input) => {
      const user = core.addDirectoryUser({
        ...input,
        externalUserState:
          input.externalUserState ?? (input.userType === 'Guest' ? 'PendingAcceptance' : null),
      });
      return {
        ...user,
        botIdentity: { id: `29:${user.id}`, aadObjectId: user.id, name: user.displayName },
      };
    },
  });

  reg.seeder({
    name: 'teams-channel',
    description: 'Add a channel to a team (creating the team when teamId is new)',
    params: z.object({
      teamId: z.string().optional(),
      teamDisplayName: z.string().optional(),
      id: z.string().optional(),
      displayName: z.string().optional(),
      description: z.string().nullable().optional(),
      membershipType: z.enum(['standard', 'private', 'shared']).optional(),
    }),
    run: (input) => core.addTeamChannel(input),
  });

  reg.seeder({
    name: 'teams-chat',
    description: 'Add a Teams chat (with optional members and messages) served by Graph /chats',
    params: z.object({
      id: z.string().optional(),
      topic: z.string().nullable().optional(),
      chatType: z.enum(['oneOnOne', 'group', 'meeting']).optional(),
      members: z
        .array(
          z.object({
            id: z.string().optional(),
            displayName: z.string().optional(),
            userId: z.string().nullable().optional(),
          }),
        )
        .optional(),
      messages: z
        .array(
          z.object({
            id: z.string().optional(),
            from: z.string().optional(),
            fromName: z.string().optional(),
            content: z.string().optional(),
          }),
        )
        .optional(),
    }),
    run: (input) => core.addChat(input),
  });

  reg.seeder({
    name: 'meeting',
    description:
      'Create an online meeting directly (as if the app created it via Graph), returning its id and join URL for artifact seeding',
    params: z.object({
      organizerUserId: z.string().optional(),
      subject: z.string().optional(),
      startDateTime: z.string().optional(),
      endDateTime: z.string().optional(),
    }),
    run: ({ organizerUserId, subject, startDateTime, endDateTime }) =>
      core.createOnlineMeeting(organizerUserId ?? 'emulated-organizer', { subject, startDateTime, endDateTime }),
  });

  const meetingArtifactParams = z.object({
    meetingId: z.string(),
    id: z.string().optional(),
    content: z.string().optional(),
    createdDateTime: z.string().optional(),
  });

  reg.seeder({
    name: 'meeting-recording',
    description:
      'Add a recording to an online meeting and push Graph change notifications to live getAllRecordings subscriptions',
    params: meetingArtifactParams,
    run: async ({ meetingId, id, content, createdDateTime }) => {
      const artifact = core.addMeetingArtifact('recording', meetingId, { id, content, createdDateTime });
      const deliveries = await deliverMeetingArtifactNotifications(core, artifact, core.env);
      return { artifact, deliveries };
    },
  });

  reg.seeder({
    name: 'meeting-transcript',
    description:
      'Add a VTT transcript to an online meeting and push Graph change notifications to live getAllTranscripts subscriptions',
    params: meetingArtifactParams,
    run: async ({ meetingId, id, content, createdDateTime }) => {
      const artifact = core.addMeetingArtifact('transcript', meetingId, { id, content, createdDateTime });
      const deliveries = await deliverMeetingArtifactNotifications(core, artifact, core.env);
      return { artifact, deliveries };
    },
  });

  reg.seeder({
    name: 'call-record',
    description:
      'Add a Teams Phone call detail record and push Graph change notifications to live communications/callRecords subscriptions (answered:false seeds a missed call)',
    params: z.object({
      id: z.string().optional(),
      direction: z.enum(['inbound', 'outbound']).optional(),
      callerNumber: z.string().optional(),
      calleeNumber: z.string().optional(),
      organizerUserId: z.string().optional(),
      startedAt: z.string().optional(),
      durationSeconds: z.number().int().nonnegative().optional(),
      answered: z.boolean().optional(),
      modality: z.enum(['audio', 'video']).optional(),
    }),
    run: async (input) => {
      const record = core.addCallRecord(input);
      const deliveries = await deliverCallRecordNotifications(core, record, core.env);
      core.recordCallDeliveries(record.id, deliveries);
      return { callRecord: record, deliveries };
    },
  });

  const callArtifactParams = z.object({
    callId: z.string(),
    id: z.string().optional(),
    content: z.string().optional(),
    createdDateTime: z.string().optional(),
  });

  reg.seeder({
    name: 'call-recording',
    description:
      'Attach a recording to a Teams Phone call, ready for the app to poll (ad hoc calls have no artifact change notification)',
    params: callArtifactParams,
    run: ({ callId, id, content, createdDateTime }) => ({
      artifact: core.addCallArtifact('recording', callId, { id, content, createdDateTime }),
    }),
  });

  reg.seeder({
    name: 'call-transcript',
    description:
      'Attach a VTT transcript to a Teams Phone call, ready for the app to poll and summarize onto the linked ticket',
    params: callArtifactParams,
    run: ({ callId, id, content, createdDateTime }) => ({
      artifact: core.addCallArtifact('transcript', callId, { id, content, createdDateTime }),
    }),
  });

  reg.seeder({
    name: 'bot-activity',
    description:
      "Sign and POST an inbound Bot Framework activity at the app's bot endpoint, returning the app's synchronous reply (tokenAgeSeconds backdates the signed token to test expiry)",
    params: z.object({
      type: z.enum(['message', 'invoke', 'conversationUpdate']).optional(),
      text: z.string().optional(),
      fromId: z.string().optional(),
      fromAadObjectId: z.string().optional(),
      fromName: z.string().optional(),
      conversationId: z.string().optional(),
      conversationType: z.enum(['personal', 'groupChat', 'channel']).optional(),
      tenantId: z.string().optional(),
      serviceUrl: z.string().optional(),
      value: z.record(z.string(), z.unknown()).optional(),
      targetUrl: z.string().optional(),
      appId: z.string().optional(),
      tokenAgeSeconds: z.number().int().nonnegative().optional(),
    }),
    run: (input) => deliverInboundBotActivity(core, input, core.env),
  });

  reg.action({
    name: 'clear-bot-activities',
    description: 'Drop every captured outbound Bot Framework activity',
    run: () => ({ cleared: core.clearBotActivities() }),
  });

  reg.action({
    name: 'install-teams-app',
    description:
      'Upload a Teams app package (base64 zip) the way an admin does in Teams: Microsoft limits are checked and an installed app is updated only to a higher version',
    params: z.object({ zipBase64: z.string().min(1), tenantId: z.string().optional() }),
    run: ({ zipBase64, tenantId }) => {
      try {
        return core.installTeamsApp(Buffer.from(zipBase64, 'base64'), tenantId);
      } catch (error) {
        throw error instanceof TeamsAppPackageError ? new ControlError(422, error.message) : error;
      }
    },
  });

  reg.action({
    name: 'expire-access-tokens',
    description: 'Expire every issued access token so the next Graph call 401s',
    run: () => ({ expired: core.expireAccessTokens() }),
  });

  reg.action({
    name: 'revoke-refresh-token',
    description: 'Revoke a refresh token so the next refresh grant fails with invalid_grant',
    params: z.object({ refreshToken: z.string() }),
    run: ({ refreshToken }) => ({ revoked: core.revokeRefreshToken(refreshToken) }),
  });

  reg.action({
    name: 'configure',
    description:
      'Tune token behavior (access token TTL, refresh-token rotation) and the inbound bot activity defaults',
    params: z.object({
      accessTokenTtlSeconds: z.number().int().positive().optional(),
      rotateRefreshTokens: z.boolean().optional(),
      botTargetUrl: z.string().optional(),
      botServiceUrl: z.string().optional(),
      botAppId: z.string().optional(),
      defaultActor: z
        .object({
          fromAadObjectId: z.string().nullable().optional(),
          fromId: z.string().nullable().optional(),
          fromName: z.string().nullable().optional(),
          conversationId: z.string().nullable().optional(),
          conversationType: z.enum(['personal', 'groupChat', 'channel']).nullable().optional(),
          tenantId: z.string().nullable().optional(),
        })
        .optional(),
    }),
    run: ({ accessTokenTtlSeconds, rotateRefreshTokens, botTargetUrl, botServiceUrl, botAppId, defaultActor }) => {
      if (accessTokenTtlSeconds !== undefined) core.accessTokenTtlSeconds = accessTokenTtlSeconds;
      if (rotateRefreshTokens !== undefined) core.rotateRefreshTokens = rotateRefreshTokens;
      if (botTargetUrl !== undefined) core.botConfig.targetUrl = botTargetUrl;
      if (botServiceUrl !== undefined) core.botConfig.serviceUrl = botServiceUrl;
      if (botAppId !== undefined) core.botConfig.appId = botAppId;
      if (defaultActor !== undefined) {
        for (const [key, value] of Object.entries(defaultActor)) {
          (core.defaultActor as Record<string, unknown>)[key] = value ?? undefined;
        }
      }
      return {
        accessTokenTtlSeconds: core.accessTokenTtlSeconds,
        rotateRefreshTokens: core.rotateRefreshTokens,
        bot: { ...core.botConfig },
        defaultActor: { ...core.defaultActor },
      };
    },
  });

  reg.action({
    name: 'teams-meeting-configuration',
    description:
      'Turn the tenant-wide transcript settings on or off, as Set-CsTeamsMeetingConfiguration does: Graph transcript access and speaker names',
    params: z.object({
      enableGraphTranscriptAccess: z.boolean().optional(),
      enableAttributedTranscripts: z.boolean().optional(),
    }),
    run: ({ enableGraphTranscriptAccess, enableAttributedTranscripts }) => {
      const configuration = core.teamsMeetingConfiguration;
      if (enableGraphTranscriptAccess !== undefined) configuration.enableGraphTranscriptAccess = enableGraphTranscriptAccess;
      if (enableAttributedTranscripts !== undefined) configuration.enableAttributedTranscripts = enableAttributedTranscripts;
      return { ...configuration };
    },
  });

  reg.action({
    name: 'save-seed-preset',
    description: 'Store a named seed payload so the console can replay it without retyping',
    params: z.object({
      name: z.string().min(1),
      seeder: z.string().min(1),
      payload: z.record(z.string(), z.unknown()),
    }),
    run: ({ name, seeder, payload }) => core.saveSeedPreset(name, seeder, payload),
  });

  reg.action({
    name: 'delete-seed-preset',
    description: 'Remove a stored seed preset',
    params: z.object({ name: z.string().min(1) }),
    run: ({ name }) => ({ deleted: core.deleteSeedPreset(name) }),
  });

  reg.fault({
    name: 'operation-fault',
    description:
      'Fail a specific operation ("token", "<METHOD> <graph path>" like "GET /me", or "<METHOD> <connector path>" like "POST /v3/conversations") with a fixed response, optionally only N times. A trailing "*" matches by prefix, so variable reply paths such as "POST /v3/conversations/x/activities/*" are targetable.',
    params: z.object({
      operation: z.string(),
      status: z.number().int().min(400).max(599).default(500),
      body: z.unknown().optional(),
      remaining: z.number().int().positive().optional(),
    }),
    arm: ({ operation, status, body, remaining }) => {
      core.injectOperationFault(operation, { status: status ?? 500, body: body ?? { error: 'injected_fault' }, remaining });
    },
    disarm: () => core.clearOperationFaults(),
  });

  reg.stateView({
    name: 'messages',
    description: 'Mailbox messages',
    get: () => [...core.messages.values()],
  });

  reg.stateView({
    name: 'subscriptions',
    description: 'Change-notification subscriptions (including owning client)',
    get: () => [...core.subscriptions.values()],
  });

  reg.stateView({
    name: 'organizations',
    description: 'Entra organizations',
    get: () => core.listOrganizations(),
  });

  reg.stateView({
    name: 'directory-users',
    description: 'Entra directory users',
    get: () => core.listDirectoryUsers(),
  });

  reg.stateView({
    name: 'applications',
    description: 'Entra application registrations created through Graph',
    get: () => [...core.applications.values()],
  });

  reg.stateView({
    name: 'service-principals',
    description: 'Entra service principals created through Graph',
    get: () => [...core.servicePrincipals.values()],
  });

  reg.stateView({
    name: 'bot-activities',
    description: 'Outbound Bot Framework activities the bot pushed at the connector, newest last',
    get: () => [...core.capturedBotActivities],
  });

  reg.stateView({
    name: 'activity-notifications',
    description: 'Graph teamwork/sendActivityNotification calls',
    get: () => [...core.activityNotifications],
  });

  reg.stateView({
    name: 'send-mails',
    description: 'Outbound Graph sendMail requests captured by the simulator; these are not delivered email',
    get: () => [...core.capturedSendMail],
  });

  reg.stateView({
    name: 'teams',
    description: 'Teams and their channels',
    get: () => [...core.teams.values()],
  });

  reg.stateView({
    name: 'teams-apps',
    description: 'Apps uploaded to Teams, with the name, icons and color Teams would show',
    get: () => [...core.installedTeamsApps.values()],
  });

  reg.stateView({
    name: 'chats',
    description: 'Teams chats with their messages',
    get: () =>
      [...core.chats.values()].map((chat) => ({ ...chat, messages: core.chatMessages.get(chat.id) ?? [] })),
  });

  reg.stateView({
    name: 'online-meetings',
    description: 'Online meetings with their recordings and transcripts',
    get: () =>
      [...core.onlineMeetings.values()].map((meeting) => ({
        ...meeting,
        artifacts: (core.meetingArtifacts.get(meeting.id) ?? []).map(({ content, ...artifact }) => ({
          ...artifact,
          contentBytes: content.length,
        })),
      })),
  });

  reg.stateView({
    name: 'teams-meeting-configuration',
    description: 'Tenant-wide transcript settings (Graph transcript access, speaker names)',
    get: () => ({ ...core.teamsMeetingConfiguration }),
  });

  reg.stateView({
    name: 'call-records',
    description:
      'Teams Phone call detail records with their notification delivery results and captured artifacts',
    get: () =>
      [...core.callRecords.values()].map((record) => ({
        ...record,
        deliveries: core.callRecordDeliveries.get(record.id) ?? [],
        artifacts: (core.callArtifacts.get(record.id) ?? []).map(({ content, ...artifact }) => ({
          ...artifact,
          contentBytes: content.length,
        })),
      })),
  });

  reg.stateView({
    name: 'calendar-events',
    description: 'Calendar events created through Graph /users/{id}/events',
    get: () => [...core.calendarEvents.values()],
  });

  reg.stateView({
    name: 'faults',
    description: 'Armed operation faults',
    get: () => Object.fromEntries(core.faults),
  });

  reg.stateView({
    name: 'config',
    description: 'Token behavior, signed-in identity and inbound bot activity configuration',
    get: () => ({
      accessTokenTtlSeconds: core.accessTokenTtlSeconds,
      rotateRefreshTokens: core.rotateRefreshTokens,
      signedInUser: { ...core.signedInUser },
      bot: { ...core.botConfig },
      defaultActor: { ...core.defaultActor },
    }),
  });

  reg.stateView({
    name: 'seed-presets',
    description: 'Named seed payloads saved from the console',
    get: () => core.listSeedPresets(),
  });
}
