import express from 'express';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import type { HostEnv } from '@alga-psa/emulator-host';
import {
  GraphApiError,
  OAuthError,
  publicEvent,
  publicOnlineMeeting,
  publicSubscription,
  publicTeam,
  UNATTRIBUTED_TRANSCRIPT_TYPE,
  unattributedTranscript,
} from './core';
import type { MsGraphCore } from './core';
import { BOT_FRAMEWORK_ISSUER, botFrameworkJwks } from './botFramework';
import { entraJwks } from './entraOidc';
import { deliverCalendarNotifications, deliverNotifications, validateNotificationUrl } from './notifier';

interface Authed {
  clientId: string;
  tenantId: string;
}

function authed(res: Response): Authed {
  return res.locals.access as Authed;
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** `$select` as Graph applies it: the named properties, and always `id`. */
function parseSelect(raw: unknown): Set<string> | null {
  if (typeof raw !== 'string') return null;
  const fields = raw.split(',').map((field) => field.trim()).filter(Boolean);
  return fields.length > 0 ? new Set(fields) : null;
}

function applySelect(full: Record<string, unknown>, select: Set<string> | null): Record<string, unknown> {
  if (!select) return full;
  return Object.fromEntries(Object.entries(full).filter(([key]) => key === 'id' || select.has(key)));
}

/**
 * Microsoft's token endpoint takes client credentials either in the form body
 * (client_secret_post) or as an HTTP Basic header (client_secret_basic, RFC 6749
 * 2.3.1, form-urlencoded halves). Auth.js sends the header by default and omits
 * the body fields entirely, so a simulator that only read the body would 401
 * every browser sign-in. Body fields still win where a client sends both.
 */
function clientSecretBasicCredentials(req: Request): { client_id?: string; client_secret?: string } {
  const header = String(req.headers.authorization ?? '');
  const encoded = /^Basic\s+(.+)$/i.exec(header)?.[1];
  if (!encoded) {
    return {};
  }

  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) {
    return {};
  }

  return {
    client_id: formUrlDecode(decoded.slice(0, separator)),
    client_secret: formUrlDecode(decoded.slice(separator + 1)),
  };
}

function formUrlDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch {
    return value;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** The "Sign in" error page login.microsoftonline.com renders instead of redirecting. */
function oauthErrorPage(err: OAuthError): string {
  return `<!DOCTYPE html><html><head><title>Sign in to your account</title></head><body>`
    + `<h1>Sign in</h1><div id="errorText">${escapeHtml(err.description)}</div>`
    + `<p>Trace ID: ${escapeHtml(err.ids.traceId)}<br>Correlation ID: ${escapeHtml(err.ids.correlationId)}<br>`
    + `Timestamp: ${escapeHtml(err.ids.timestamp)}</p></body></html>`;
}

/**
 * Vendor surface: Microsoft login (OAuth2 v2.0), the Graph v1.0 routes Alga's
 * email and Teams integrations use, and the Bot Framework connector plus its
 * OpenID/JWKS surface. Point MICROSOFT_LOGIN_BASE_URL, MICROSOFT_GRAPH_BASE_URL
 * (including the /v1.0 suffix) and TEAMS_BOT_OPENID_CONFIG_URL at this emulator.
 */
export function wire(router: Router, core: MsGraphCore, env: HostEnv): void {
  router.use(express.json());
  router.use(express.urlencoded({ extended: false }));

  // --- Bot Framework identity provider ---
  // Registered before the /:tenant login routes so the well-known paths win.

  router.get('/v1/.well-known/openidconfiguration', (req, res) => {
    res.json({
      issuer: BOT_FRAMEWORK_ISSUER,
      jwks_uri: `${req.protocol}://${req.get('host')}/v1/.well-known/keys`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
  });

  router.get('/v1/.well-known/keys', (_req, res) => {
    res.json(botFrameworkJwks());
  });

  // --- Microsoft login surface ---

  router.get('/:tenant/v2.0/.well-known/openid-configuration', (req, res) => {
    const base = `${req.protocol}://${req.get('host')}/${encodeURIComponent(String(req.params.tenant))}`;
    res.json({
      issuer: `${base}/v2.0`, authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
      token_endpoint: `${base}/oauth2/v2.0/token`, jwks_uri: `${base}/discovery/v2.0/keys`,
      userinfo_endpoint: `${req.protocol}://${req.get('host')}/oidc/userinfo`,
      response_types_supported: ['code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    });
  });
  router.get('/:tenant/discovery/v2.0/keys', (_req, res) => res.json(entraJwks()));
  router.get('/oidc/userinfo', (req, res) => {
    core.authenticate(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    res.json({ ...core.signedInUser, sub: core.signedInUser.id });
  });

  router.get('/:tenant/oauth2/v2.0/authorize', (req, res) => {
    const clientId = String(req.query.client_id ?? '');
    const redirectUri = String(req.query.redirect_uri ?? '');
    if (!clientId || !redirectUri) {
      throw new GraphApiError(400, { error: 'invalid_client' });
    }
    let code: string;
    try {
      code = core.authorize(clientId, redirectUri, {
        nonce: req.query.nonce ? String(req.query.nonce) : undefined,
        scope: req.query.scope ? String(req.query.scope) : undefined,
        codeChallenge: req.query.code_challenge ? String(req.query.code_challenge) : undefined,
        codeChallengeMethod: req.query.code_challenge_method ? String(req.query.code_challenge_method) : undefined,
        authorityTenant: String(req.params.tenant),
      });
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      if (err.aadsts === 50194) {
        // Audience errors are returned to the (registered) redirect URI.
        const callback = new URL(redirectUri);
        callback.searchParams.set('error', err.error);
        callback.searchParams.set('error_description', err.body.error_description);
        if (req.query.state) callback.searchParams.set('state', String(req.query.state));
        res.redirect(302, callback.toString());
        return;
      }
      // 50011 / 700016 / 50020: Microsoft-hosted error page, never a redirect.
      res.status(400).type('html').send(oauthErrorPage(err));
      return;
    }
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    if (req.query.state) {
      callback.searchParams.set('state', String(req.query.state));
    }
    res.redirect(302, callback.toString());
  });

  router.post('/:tenant/oauth2/v2.0/token', (req, res) => {
    const fault = core.consumeFault(`token:${req.params.tenant}`) ?? core.consumeFault('token');
    if (fault) {
      res.status(fault.status).json(fault.body);
      return;
    }
    try {
      res.json(
        core.grantToken({
          ...clientSecretBasicCredentials(req),
          ...req.body,
          authorityTenant: String(req.params.tenant),
          oidcIssuer: `${req.protocol}://${req.get('host')}/${encodeURIComponent(String(req.params.tenant))}/v2.0`,
        }),
      );
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      res.status(err.status).json(err.body);
    }
  });

  router.get('/:tenant/v2.0/adminconsent', (req, res) => {
    const clientId = String(req.query.client_id ?? '');
    const redirectUri = String(req.query.redirect_uri ?? '');
    if (!clientId || !redirectUri) {
      throw new GraphApiError(400, { error: 'invalid_request' });
    }
    const callback = new URL(redirectUri);
    callback.searchParams.set('admin_consent', 'true');
    callback.searchParams.set('tenant', '11111111-2222-4333-8444-555555555555');
    if (req.query.state) callback.searchParams.set('state', String(req.query.state));
    res.redirect(302, callback.toString());
  });

  // --- Bot Framework connector surface ---
  // These hang off the root router, so they need their own auth + fault gate;
  // the /v1.0 middleware below does not reach them.

  router.use('/v3', (req, res, next) => {
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    res.locals.access = core.authenticate(bearer);
    // req.path is mount-relative here, so fault keys read "POST /v3/...".
    // Decoded, because the connector percent-encodes conversation ids and
    // faults are armed with the readable id ("19:...@thread.v2").
    const fault = core.consumeFault(`${req.method} /v3${decodePath(req.path)}`);
    if (fault) {
      res.status(fault.status).json(fault.body);
      return;
    }
    next();
  });

  router.post('/v3/conversations', (req, res) => {
    res.status(201).json({ id: core.createConversation(req.body ?? {}).id });
  });

  router.post('/v3/conversations/:conversationId/activities', (req, res) => {
    const captured = core.recordBotActivity({
      method: 'POST',
      conversationId: String(req.params.conversationId),
      activity: req.body ?? {},
    });
    res.json({ id: captured.id });
  });

  router.post('/v3/conversations/:conversationId/activities/:activityId', (req, res) => {
    const captured = core.recordBotActivity({
      method: 'POST',
      conversationId: String(req.params.conversationId),
      pathActivityId: String(req.params.activityId),
      activity: req.body ?? {},
    });
    res.json({ id: captured.id });
  });

  router.put('/v3/conversations/:conversationId/activities/:activityId', (req, res) => {
    const captured = core.recordBotActivity({
      method: 'PUT',
      conversationId: String(req.params.conversationId),
      pathActivityId: String(req.params.activityId),
      activity: req.body ?? {},
    });
    res.json({ id: captured.id });
  });

  // --- Graph API surfaces: shared authentication, versioned routes ---

  router.use(['/v1.0', '/beta'], (req, res, next) => {
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    res.locals.access = core.authenticate(bearer);
    res.set('request-id', randomUUID());
    if (req.get('client-request-id')) res.set('client-request-id', req.get('client-request-id')!);
    const fault = core.consumeFault(`${authed(res).tenantId}:${req.method} ${req.path}`)
      ?? core.consumeFault(`${req.method} ${req.path}`);
    if (fault) {
      res.status(fault.status).json(fault.body);
      return;
    }
    next();
  });

  const graph = express.Router();
  const graphBeta = express.Router();
  router.use('/beta', graphBeta);
  router.use('/v1.0', graph);
  router.use('/beta', graph);

  // Read through to core state: the `signed-in-user` seeder can change the
  // identity Graph reports mid-run, exactly as another account signing in does.
  const mailboxUser = () => core.signedInUser;
  graph.get('/me', (_req, res) => res.json(mailboxUser()));

  // Graph simulator only: capture the send request for adapter smoke tests.
  // It does not model Entra consent, Exchange Send As, or real mail delivery.
  const captureSendMail = (req: Request, res: Response, mailbox: string | null) => {
    const rawPath = req.originalUrl.split('?')[0];
    const rawMailbox = rawPath.match(/^\/v1\.0\/users\/([^/]+)\/sendMail$/)?.[1] ?? null;
    core.recordSendMail({
      route: rawPath,
      mailbox,
      encodedMailbox: rawMailbox,
      payload: req.body ?? {},
      contentType: req.get('content-type') ?? null,
    });
    res.status(202).end();
  };

  const mimeBody = express.text({ type: 'text/plain', limit: '4mb' });
  graph.post('/me/sendMail', mimeBody, (req, res) => captureSendMail(req, res, null));
  graph.post('/users/:mailbox/sendMail', mimeBody, (req, res) =>
    captureSendMail(req, res, decodePath(String(req.params.mailbox)))
  );

  // Entra self-tenant smoke surface. The production adapter deliberately uses
  // these standard Graph routes when ENTRA_DIRECT_SMOKE_SELF_TENANT_MODE=true,
  // avoiding a dependency on a real CSP/GDAP relationship during local tests.
  graph.get('/organization', (_req, res) => {
    res.json({ value: core.listOrganizations() });
  });

  const page = (req: Request, values: unknown[]) => {
    const top = Math.max(1, Math.min(999, Number(req.query.$top) || 100));
    const skip = Math.max(0, Number(req.query.$skip) || 0);
    const next = new URL(req.originalUrl, `${req.protocol}://${req.get('host')}`);
    next.searchParams.set('$skip', String(skip + top));
    return { value: values.slice(skip, skip + top),
      ...(skip + top < values.length ? { '@odata.nextLink': next.toString() } : {}) };
  };
  graphBeta.get('/tenantRelationships/managedTenants/tenants', (req, res) => {
    res.json(page(req, core.listOrganizations().map(org => ({
      tenantId: org.id, displayName: org.displayName,
      defaultDomainName: org.verifiedDomains.find(domain => domain.isDefault)?.name,
    }))));
  });
  graph.get('/users', (req, res) => {
    res.json(page(req, core.listDirectoryUsers()));
  });
  graph.get('/groups', (req, res) => res.json(page(req, [...core.directoryGroups.values()])));
  graph.get('/groups/:groupId', (req, res) => {
    const group = core.directoryGroups.get(String(req.params.groupId));
    if (!group) throw new GraphApiError(404, { error: { code: 'Request_ResourceNotFound', message: 'Group not found' } });
    res.json(group);
  });
  graph.post('/users/:userId/checkMemberGroups', (req, res) => {
    res.json({ value: (req.body.groupIds ?? []).filter((id: string) =>
      core.directoryGroups.get(id)?.memberIds.includes(String(req.params.userId))) });
  });

  graph.get('/users/:userId', (req, res) => {
    const userId = String(req.params.userId);
    const directoryUser = core.directoryUsers.get(userId) ?? [...core.directoryUsers.values()]
      .find(user => user.userPrincipalName?.toLowerCase() === userId.toLowerCase());
    if (directoryUser) {
      res.json(core.getDirectoryUser(directoryUser.id));
      return;
    }
    // Real Graph 404s unknown ids. Only the emulated mailbox identity keeps
    // resolving un-seeded, for the email module's fixed test principal —
    // answering every id used to mask lookup-failure handling bugs.
    if (userId === mailboxUser().id || userId.toLowerCase() === mailboxUser().userPrincipalName.toLowerCase()) {
      res.json(mailboxUser());
      return;
    }
    throw new GraphApiError(404, { error: { code: 'Request_ResourceNotFound', message: `Resource '${userId}' does not exist.` } });
  });

  // Teams surface: activity feed notifications plus the channel/chat lookups
  // the Teams integration resolves conversation targets with.
  graph.post('/users/:userId/teamwork/sendActivityNotification', (req, res) => {
    core.recordActivityNotification(String(req.params.userId), req.body ?? {});
    res.status(202).end();
  });

  graph.get('/teams', (_req, res) => {
    res.json({ value: [...core.teams.values()].map(publicTeam) });
  });

  graph.get('/teams/:teamId', (req, res) => {
    res.json(publicTeam(core.getTeam(String(req.params.teamId))));
  });

  graph.get('/teams/:teamId/channels', (req, res) => {
    res.json({ value: core.getTeam(String(req.params.teamId)).channels });
  });

  graph.get('/chats', (_req, res) => {
    res.json({ value: [...core.chats.values()] });
  });

  graph.get('/chats/:chatId', (req, res) => {
    res.json(core.getChat(String(req.params.chatId)));
  });

  graph.get('/chats/:chatId/messages', (req, res) => {
    res.json({ value: core.listChatMessages(String(req.params.chatId)) });
  });

  // Delegated primary-calendar surface used by CalendarAdapter. The emulator
  // currently has one delegated mailbox; this is not Entra user isolation.
  graph.get('/me/outlook/masterCategories', (req, res) => {
    const filter = String(req.query.$filter || '').match(/^displayName eq '((?:[^']|'')*)'$/);
    const name = filter?.[1].replace(/''/g, "'").toLowerCase();
    res.json({ value: [...core.masterCategories.values()].filter(category => !name || category.displayName.toLowerCase() === name) });
  });
  graph.post('/me/outlook/masterCategories', (req, res) => {
    const { displayName, color } = req.body;
    if (typeof displayName !== 'string' || !displayName.trim() || !/^preset(?:[0-9]|1[0-9]|2[0-4])$/.test(color)) {
      res.status(400).json({ error: { code: 'ErrorInvalidRequest', message: 'Expected a displayName and preset0 through preset24 color.' } }); return;
    }
    if ([...core.masterCategories.values()].some(category => category.displayName.toLowerCase() === displayName.toLowerCase())) {
      res.status(409).json({ error: { code: 'ErrorNameAlreadyExists' } }); return;
    }
    const category = { id: randomUUID(), displayName, color };
    core.masterCategories.set(category.id, category);
    res.status(201).json(category);
  });
  const primaryCalendar = { id: 'calendar', name: 'Calendar', isDefaultCalendar: true };
  graph.get('/me/calendar', (_req, res) => res.json(primaryCalendar));
  graph.get('/me/calendars', (_req, res) => res.json({ value: [primaryCalendar] }));
  graph.get('/me/calendarView/delta', (req, res) => {
    // $select is how a client asks for type/seriesMasterId/originalStart, which
    // Graph omits by default — without them an expanded occurrence is
    // indistinguishable from a standalone event.
    const allowed = new Set(['startDateTime', 'endDateTime', '$deltatoken', '$skiptoken', '$select']);
    const token = req.query.$deltatoken || req.query.$skiptoken;
    if (Object.keys(req.query).some(key => !allowed.has(key)) ||
        (req.query.$deltatoken && req.query.$skiptoken) ||
        (token && (req.query.startDateTime || req.query.endDateTime))) {
      throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery' } });
    }
    const select = parseSelect(req.query.$select);
    const prefer = req.get('prefer') ?? '';
    if (prefer && !/^odata\.maxpagesize=\d+$/.test(prefer)) {
      throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery' } });
    }
    const result = core.calendarDelta(authed(res).clientId, mailboxUser().id, {
      start: req.query.startDateTime ? String(req.query.startDateTime) : undefined,
      end: req.query.endDateTime ? String(req.query.endDateTime) : undefined,
      deltaToken: req.query.$deltatoken ? String(req.query.$deltatoken) : undefined,
      skipToken: req.query.$skiptoken ? String(req.query.$skiptoken) : undefined,
      pageSize: prefer ? Number(prefer.split('=')[1]) : undefined,
    });
    const next = new URL(`${req.protocol}://${req.get('host')}/v1.0/me/calendarView/delta`);
    next.searchParams.set(result.skipToken ? '$skiptoken' : '$deltatoken', result.skipToken ?? result.deltaToken!);
    // Graph's own next/delta links carry the original $select forward.
    if (typeof req.query.$select === 'string') next.searchParams.set('$select', req.query.$select);
    res.json({
      value: result.value.map(event => '@removed' in event
        ? event
        : applySelect(publicEvent(event) as Record<string, unknown>, select)),
      [result.skipToken ? '@odata.nextLink' : '@odata.deltaLink']: next.toString(),
    });
  });
  const ownedEvent = (id: string) => {
    const event = core.getCalendarEvent(id);
    if (event.organizerUserId !== mailboxUser().id) {
      throw new GraphApiError(404, { error: { code: 'ErrorItemNotFound' } });
    }
    return event;
  };
  graph.get('/me/calendar/events', (req, res) => {
    let events = [...core.calendarEvents.values()].filter(event => event.organizerUserId === mailboxUser().id);
    if (req.query.$filter) {
      const range = String(req.query.$filter).match(/^start\/dateTime ge '([^']+)' and end\/dateTime le '([^']+)'$/);
      if (!range || !Number.isFinite(Date.parse(range[1])) || !Number.isFinite(Date.parse(range[2]))) {
        throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery', message: 'Only adapter UTC date-range filters are modeled' } });
      }
      const utcTime = (value: unknown) => {
        const date = value as { dateTime?: string; timeZone?: string } | null;
        if (date?.timeZone && date.timeZone !== 'UTC') {
          throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery', message: 'Non-UTC calendar filtering is not modeled' } });
        }
        const dateTime = date?.dateTime ?? '';
        // Graph dateTimeTimeZone commonly carries a wall-clock value without
        // an offset. An explicitly UTC event must not use the host timezone.
        return Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/i.test(dateTime) ? dateTime : `${dateTime}Z`);
      };
      events = events.filter(event => utcTime(event.start) >= Date.parse(range[1]) && utcTime(event.end) <= Date.parse(range[2]));
    }
    if (req.query.$orderby && req.query.$orderby !== 'start/dateTime') {
      throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery' } });
    }
    events.sort((a, b) => String((a.start as any)?.dateTime).localeCompare(String((b.start as any)?.dateTime)));
    res.json({ value: events.map(publicEvent) });
  });
  graph.post('/me/calendar/events', route(async (req, res) => {
    const event = core.createCalendarEvent(mailboxUser().id, req.body ?? {});
    await deliverCalendarNotifications(core, event, 'created', env);
    res.status(201).json(publicEvent(event));
  }));
  // Both shapes serve the same item: the adapter reads a series master through
  // /me/events/{seriesMasterId}, and its own calendar events through
  // /me/calendar/events/{id}. Either way the master carries its recurrence.
  graph.get(['/me/calendar/events/:eventId/instances', '/me/events/:eventId/instances'], (req, res) => {
    const master = ownedEvent(String(req.params.eventId));
    const instances = core.listCalendarInstances(master, Date.parse(String(req.query.startDateTime)), Date.parse(String(req.query.endDateTime)));
    const select = parseSelect(req.query.$select);
    res.json({ value: instances.map(event => applySelect(publicEvent(event) as Record<string, unknown>, select)) });
  });
  graph.get('/me/calendar/events/:eventId', (req, res) => res.json(publicEvent(ownedEvent(String(req.params.eventId)))));
  graph.get('/me/events/:eventId', (req, res) => res.json(publicEvent(ownedEvent(String(req.params.eventId)))));
  graph.patch('/me/calendar/events/:eventId', route(async (req, res) => {
    ownedEvent(String(req.params.eventId));
    const event = core.updateCalendarEvent(String(req.params.eventId), req.body ?? {});
    await deliverCalendarNotifications(core, event, 'updated', env);
    res.json(publicEvent(event));
  }));
  graph.delete('/me/calendar/events/:eventId', route(async (req, res) => {
    const event = ownedEvent(String(req.params.eventId));
    core.deleteCalendarEvent(String(req.params.eventId));
    await deliverCalendarNotifications(core, event, 'deleted', env);
    res.status(204).end();
  }));

  // Meetings surface: calendar events that carry a Teams meeting, onlineMeetings
  // (creation probe, join-URL resolution), and recording/transcript artifacts.
  graph.post('/users/:userId/events', (req, res) => {
    res.status(201).json(publicEvent(core.createCalendarEvent(String(req.params.userId), req.body ?? {})));
  });

  // Only the extended-property lookup that durable Teams create/recover uses
  // is modeled; any other $filter is refused rather than silently ignored.
  graph.get('/users/:userId/events', (req, res) => {
    const userId = String(req.params.userId);
    const rawFilter = req.query.$filter;
    let events = [...core.calendarEvents.values()].filter(event => event.organizerUserId === userId);
    if (rawFilter !== undefined) {
      const match = typeof rawFilter === 'string'
        ? rawFilter.match(/^singleValueExtendedProperties\/Any\(ep:\s*ep\/id eq '((?:[^']|'')*)' and ep\/value eq '((?:[^']|'')*)'\)$/)
        : null;
      if (!match) {
        throw new GraphApiError(400, { error: { code: 'Request_UnsupportedQuery', message: 'Only singleValueExtendedProperties/Any(ep: ep/id eq \'<id>\' and ep/value eq \'<value>\') is modeled' } });
      }
      const [id, value] = [match[1], match[2]].map(part => part.replace(/''/g, "'"));
      events = events.filter(event => Array.isArray(event.singleValueExtendedProperties)
        && event.singleValueExtendedProperties.some((p: any) => p?.id === id && p?.value === value));
    }
    const top = Number.parseInt(String(req.query.$top ?? ''), 10);
    if (Number.isFinite(top) && top >= 0) events = events.slice(0, top);
    const select = parseSelect(req.query.$select);
    res.json({
      value: events.map(event => applySelect(publicEvent(event) as Record<string, unknown>, select)),
    });
  });

  graph.patch('/users/:userId/events/:eventId', (req, res) => {
    res.json(publicEvent(core.updateCalendarEvent(String(req.params.eventId), req.body ?? {})));
  });

  graph.delete('/users/:userId/events/:eventId', (req, res) => {
    core.deleteCalendarEvent(String(req.params.eventId));
    res.status(204).end();
  });

  graph.get('/users/:userId/onlineMeetings', (req, res) => {
    const filter = String(req.query.$filter ?? '');
    const match = filter.match(/JoinWebUrl\s+eq\s+'(.+)'$/i);
    if (!match) {
      res.json({ value: [...core.onlineMeetings.values()].map(publicOnlineMeeting) });
      return;
    }
    const joinWebUrl = match[1].replace(/''/g, "'");
    res.json({ value: core.findOnlineMeetingsByJoinUrl(joinWebUrl).map(publicOnlineMeeting) });
  });

  graph.post('/users/:userId/onlineMeetings', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const meeting = core.createOnlineMeeting(String(req.params.userId), {
      subject: typeof body.subject === 'string' ? body.subject : null,
      startDateTime: typeof body.startDateTime === 'string' ? body.startDateTime : null,
      endDateTime: typeof body.endDateTime === 'string' ? body.endDateTime : null,
    });
    res.status(201).json(publicOnlineMeeting(meeting));
  });

  graph.get('/users/:userId/onlineMeetings/:meetingId', (req, res) => {
    res.json(publicOnlineMeeting(core.getOnlineMeeting(String(req.params.meetingId))));
  });

  graph.delete('/users/:userId/onlineMeetings/:meetingId', (req, res) => {
    core.deleteOnlineMeeting(String(req.params.meetingId));
    res.status(204).end();
  });

  // Tenant-wide transcript settings answer the way Microsoft does: 403 with the
  // reason in innerError.code. Meetings and ad hoc calls share them.
  const refuseTranscript = (req: Request, res: Response, code: string, message: string): never => {
    const requestId = String(res.get('request-id'));
    throw new GraphApiError(403, {
      error: {
        code: 'Forbidden',
        message,
        innerError: {
          code,
          message,
          date: core.env.clock.now().toISOString().slice(0, 19),
          'request-id': requestId,
          'client-request-id': req.get('client-request-id') ?? requestId,
        },
      },
    });
  };

  const requireArtifactAccess = (kind: 'recording' | 'transcript', req: Request, res: Response) => {
    if (kind === 'transcript' && !core.teamsMeetingConfiguration.enableGraphTranscriptAccess) {
      refuseTranscript(req, res, 'GraphAccessToTranscriptsDisabled', 'Graph API access to transcripts is disabled for this tenant.');
    }
  };

  const sendArtifactContent = (
    req: Request,
    res: Response,
    artifact: { kind: 'recording' | 'transcript'; content: string; contentType: string },
  ) => {
    if (artifact.kind === 'transcript') {
      // Only the Accept header selects this format. That $format answers 400 is an assumption.
      if (String(req.query.$format ?? '').replace(' ', '+') === UNATTRIBUTED_TRANSCRIPT_TYPE) {
        throw new GraphApiError(400, { error: { code: 'BadRequest', message: 'Invalid format specified.' } });
      }
      if (req.get('accept')?.includes(UNATTRIBUTED_TRANSCRIPT_TYPE)) {
        res.type(UNATTRIBUTED_TRANSCRIPT_TYPE).send(unattributedTranscript(artifact.content));
        return;
      }
      if (!core.teamsMeetingConfiguration.enableAttributedTranscripts) {
        refuseTranscript(
          req,
          res,
          'SpeakerAttributionNotAllowed',
          `Speaker-attributed transcript content is disabled for this tenant. Retry with Accept '${UNATTRIBUTED_TRANSCRIPT_TYPE}'.`,
        );
      }
    }
    res.type(artifact.contentType).send(artifact.content);
  };

  for (const kind of ['recording', 'transcript'] as const) {
    const segment = kind === 'recording' ? 'recordings' : 'transcripts';

    graph.get(`/users/:userId/onlineMeetings/:meetingId/${segment}`, (req, res) => {
      requireArtifactAccess(kind, req, res);
      res.json({
        value: core.listMeetingArtifacts(kind, String(req.params.meetingId)).map((artifact) => ({
          id: artifact.id,
          createdDateTime: artifact.createdDateTime,
        })),
      });
    });

    graph.get(`/users/:userId/onlineMeetings/:meetingId/${segment}/:artifactId/content`, (req, res) => {
      requireArtifactAccess(kind, req, res);
      const artifact = core.getMeetingArtifact(kind, String(req.params.meetingId), String(req.params.artifactId));
      sendArtifactContent(req, res, artifact);
    });
  }

  // Teams Phone call artifacts live on the ad hoc call, not on an online
  // meeting — a separate Graph surface with its own consent. Faithful to real
  // Graph v1.0: enumeration ONLY via the getAllRecordings/getAllTranscripts
  // functions (items carry callId); single-item get + /content by artifact id;
  // deliberately NO per-call list route — that endpoint is fiction, and
  // serving it is how the Entra-sync class of bug gets validated locally.
  for (const kind of ['recording', 'transcript'] as const) {
    const segment = kind === 'recording' ? 'recordings' : 'transcripts';

    graph.get(`/users/:userId/adhocCalls/:callId/${segment}/:artifactId`, (req, res) => {
      requireArtifactAccess(kind, req, res);
      const artifact = core.getCallArtifact(kind, String(req.params.callId), String(req.params.artifactId));
      res.json({ id: artifact.id, callId: artifact.callId, createdDateTime: artifact.createdDateTime });
    });

    graph.get(`/users/:userId/adhocCalls/:callId/${segment}/:artifactId/content`, (req, res) => {
      requireArtifactAccess(kind, req, res);
      const artifact = core.getCallArtifact(kind, String(req.params.callId), String(req.params.artifactId));
      sendArtifactContent(req, res, artifact);
    });
  }

  // getAllRecordings(userId=...,startDateTime=...,endDateTime=...) — the
  // OData function-call segment arrives literally (parens and commas are
  // URL-legal), so it lands in :fn and is parsed here.
  graph.get('/users/:userId/adhocCalls/:fn', (req, res) => {
    const fn = String(req.params.fn);
    const match = fn.match(/^(getAllRecordings|getAllTranscripts)\((.*)\)$/);
    if (!match) {
      throw new GraphApiError(400, { error: { code: 'BadRequest', message: `Resource not found for the segment '${fn}'.` } });
    }
    const kind = match[1] === 'getAllRecordings' ? ('recording' as const) : ('transcript' as const);
    requireArtifactAccess(kind, req, res);
    const args: Record<string, string> = {};
    for (const pair of match[2].split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) args[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim().replace(/^'|'$/g, ''));
    }
    const organizer = args.userId || String(req.params.userId);
    const value = core
      .listAdhocArtifactsForOrganizer(kind, organizer, {
        startDateTime: args.startDateTime,
        endDateTime: args.endDateTime,
      })
      .map((artifact) => ({ id: artifact.id, callId: artifact.callId, createdDateTime: artifact.createdDateTime }));
    res.json({ '@odata.count': value.length, value });
  });

  // Teams Phone CDR fetch. $expand=sessions is what the adapter asks for; the
  // unexpanded shape omits sessions the way real Graph does.
  graph.get('/communications/callRecords/:callRecordId', (req, res) => {
    const record = core.getCallRecord(String(req.params.callRecordId));
    const expand = String(req.query.$expand ?? '');
    if (expand.split(',').map((value) => value.trim()).includes('sessions')) {
      res.json(record);
      return;
    }
    const { sessions: _sessions, ...withoutSessions } = record;
    res.json(withoutSessions);
  });

  graph.post('/applications', (req, res) => {
    res.status(201).json(core.createApplication(req.body ?? {}));
  });

  graph.post('/applications/:applicationId/addPassword', (req, res) => {
    res.json(core.addApplicationPassword(String(req.params.applicationId)));
  });

  graph.delete('/applications/:applicationId', (req, res) => {
    core.deleteApplication(String(req.params.applicationId));
    res.status(204).end();
  });

  graph.post('/servicePrincipals', (req, res) => {
    res.status(201).json(core.createServicePrincipal(String(req.body?.appId ?? '')));
  });

  graph.delete('/servicePrincipals/:servicePrincipalId', (req, res) => {
    core.deleteServicePrincipal(String(req.params.servicePrincipalId));
    res.status(204).end();
  });

  const mailboxRoots = ['/me', '/users/:userId'];
  for (const root of mailboxRoots) {
    graph.get(`${root}/mailFolders`, (req, res) => {
      if (root.startsWith('/users/') && !String((req.params as any).userId).startsWith('me')) {
        const access = core.canAccessMailboxFolder(String((req.params as any).userId), authed(res).clientId, 'inbox', true);
        if (access === false) throw new GraphApiError(404, { error: { code: 'ErrorItemNotFound', message: 'Default folder Root not found' } });
      }
      res.json({ value: [core.getMailFolder('inbox')] });
    });

    graph.get(`${root}/mailFolders/:folderId`, (req, res) => {
      if (root.startsWith('/users/')) {
        const access = core.canAccessMailboxFolder(String((req.params as any).userId), authed(res).clientId, String((req.params as any).folderId));
        if (access === false) throw new GraphApiError(404, { error: { code: 'ErrorItemNotFound', message: 'Mail folder not found' } });
      }
      res.json(core.getMailFolder(String(req.params.folderId)));
    });

    graph.get(`${root}/mailFolders/:folderId/messages`, (req, res) => {
      if (root.startsWith('/users/')) {
        const access = core.canAccessMailboxFolder(String((req.params as any).userId), authed(res).clientId, String((req.params as any).folderId));
        if (access === false) throw new GraphApiError(404, { error: { code: 'ErrorItemNotFound', message: 'Mail folder not found' } });
      }
      core.getMailFolder(String(req.params.folderId));
      const filter = String(req.query.$filter ?? '');
      const match = filter.match(/receivedDateTime ge (.+)$/);
      const since = match ? new Date(match[1]).getTime() : 0;
      const top = Number(req.query.$top ?? 100);
      res.json({ value: core.listMessages(since, top) });
    });

    graph.get(`${root}/messages/:messageId`, (req, res) => {
      res.json(core.getMessage(String(req.params.messageId)));
    });

    // "$value" is matched as a param: a literal "$" in the route pattern
    // behaves differently across path-to-regexp builds.
    graph.get(`${root}/messages/:messageId/:variant`, (req, res) => {
      if (req.params.variant !== '$value') {
        throw new GraphApiError(404, { error: { code: 'NotFound', message: String(req.params.variant) } });
      }
      const message = core.getMessage(String(req.params.messageId));
      res.type('message/rfc822').send(core.messageMime(message));
    });
  }

  graph.get('/subscriptions', (_req, res) => {
    res.json({ value: core.listSubscriptions(authed(res).clientId).map(publicSubscription) });
  });

  graph.post('/subscriptions', route(async (req, res) => {
    const input = req.body as { notificationUrl?: string };
    if (!input?.notificationUrl) {
      throw new GraphApiError(400, { error: { code: 'ValidationError', message: 'notificationUrl is required' } });
    }
    const validationToken = `validation-${Math.floor(env.rng() * 0xffffffff).toString(16)}`;
    if (!(await validateNotificationUrl(input.notificationUrl, validationToken))) {
      throw new GraphApiError(400, { error: { code: 'ValidationError', message: 'Notification URL validation failed' } });
    }
    const subscription = core.createSubscription(authed(res).clientId, req.body);
    res.status(201).json(publicSubscription(subscription));
  }));

  graph.patch('/subscriptions/:id', (req, res) => {
    const subscription = core.getSubscription(authed(res).clientId, String(req.params.id));
    Object.assign(subscription, req.body);
    res.json(publicSubscription(subscription));
  });

  graph.delete('/subscriptions/:id', (req, res) => {
    core.deleteSubscription(authed(res).clientId, String(req.params.id));
    res.status(204).end();
  });

  // A missing route is an emulator capability gap, not a missing Graph item.
  // Returning 404 here can turn a client's misspelled DELETE URL into a false
  // idempotent success. Known routes still return their normal resource errors.
  graph.use((_req, res) => {
    res.status(501).json({
      error: {
        code: 'EmulatorUnsupportedOperation',
        message: 'This Graph operation is not implemented by the emulator.',
      },
    });
  });

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof GraphApiError) {
      const body = err.body as { error?: { code?: string; message?: string } } | null;
      // Graph errors require a developer-facing message alongside the code.
      // OAuth uses a string error and a different envelope; preserve it.
      if (body && typeof body.error === 'object' && body.error !== null &&
          typeof body.error.code === 'string' && typeof body.error.message !== 'string') {
        res.status(err.status).json({ ...body, error: {
          ...body.error, message: `The emulated Graph request failed (${body.error.code}).`,
        } });
      } else {
        res.status(err.status).json(err.body);
      }
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
}

/** Deliver change notifications for a message to all live subscriptions. */
export { deliverNotifications };
