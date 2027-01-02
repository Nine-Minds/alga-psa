'use client';

// Auth-owned admin session management UI.

import React, { useState, useEffect } from 'react';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { dateFilter, selectFilter, userFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { dateFromString } from '@alga-psa/ui/lib/dateInput';
import { toast } from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  getAllSessionsAction,
  revokeSessionAction,
  type SessionWithUser,
} from '@alga-psa/auth/actions/session-actions/sessionActions';
import { getAllUsers } from '@alga-psa/user-composition/actions/userQueryActions';
import type { IUserWithRoles } from '@alga-psa/types';
import { Monitor, Smartphone, Tablet, Globe, MapPin, Clock, LogOut, AlertTriangle, User, Mail } from 'lucide-react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';

export default function AdminSessionManagement() {
  const { t } = useTranslation('msp/profile');
  const { formatRelativeTime } = useFormatters();
  const [sessions, setSessions] = useState<SessionWithUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [users, setUsers] = useState<IUserWithRoles[]>([]);

  const fetchSessions = async () => {
    try {
      setLoading(true);
      const [sessionsData, usersData] = await Promise.all([
        getAllSessionsAction(),
        getAllUsers(true, undefined) // Include inactive users, all types
      ]);
      if (isActionPermissionError(sessionsData)) {
        throw sessionsData;
      }
      setSessions(sessionsData.sessions);
      setUsers(usersData);
    } catch (error) {
      handleError(error, t('security.sessions.messages.loadFailed', {
        defaultValue: 'Failed to load sessions',
      }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSessions();
  }, []);

  const loginMethodLabel = (method: string) => ({
    credentials: t('security.sessions.loginMethods.password'),
    google: t('security.sessions.loginMethods.google'),
    microsoft: t('security.sessions.loginMethods.microsoft'),
    keycloak: t('security.sessions.loginMethods.keycloak'),
  })[method] ?? method;

  const loginMethods = Array.from(new Set(sessions.flatMap(({ login_method }) => login_method || []))).sort();

  const list = useListController({
    id: 'sessions',
    search: { placeholder: t('security.sessions.filters.searchPlaceholder') },
    filters: [
      // Users of any type, also inactive ones that still hold a session.
      userFilter({
        key: 'user',
        name: t('security.sessions.filters.user'),
        anyone: t('security.sessions.filters.allUsers'),
        users,
        userType: null,
        getUserAvatarUrlsBatch: getUserAvatarUrlsBatchAction,
      }),
      selectFilter({
        key: 'loginMethod',
        name: t('security.sessions.filters.loginMethod'),
        options: [
          { value: 'all', label: t('security.sessions.filters.allMethods') },
          ...loginMethods.map((method) => ({ value: method, label: loginMethodLabel(method) })),
        ],
        all: 'all',
        optionsLoadLater: true,
      }),
      selectFilter({
        key: 'userType',
        name: t('security.sessions.filters.userType'),
        options: [
          { value: 'all', label: t('security.sessions.filters.allTypes') },
          { value: 'internal', label: t('security.sessions.userTypes.internal') },
          { value: 'client', label: t('security.sessions.userTypes.client') },
        ],
        all: 'all',
      }),
      dateFilter({ key: 'from', name: t('security.sessions.filters.from') }),
      dateFilter({ key: 'to', name: t('security.sessions.filters.to') }),
    ],
    address: { prefix: 'sessions.' },
    rows: sessions,
    match: (session, { search, values }) => {
      const term = search.trim().toLowerCase();
      if (term && ![session.user_name, session.user_email, session.device_name, session.ip_address]
        .some((text) => text?.toLowerCase().includes(term))) return false;
      if (values.user && session.user_id !== values.user) return false;
      if (values.loginMethod !== 'all' && session.login_method !== values.loginMethod) return false;
      if (values.userType !== 'all' && session.user_type !== values.userType) return false;
      const lastActivity = new Date(session.last_activity_at);
      const from = dateFromString(values.from);
      if (from && lastActivity < from) return false;
      const to = dateFromString(values.to);
      return !to || lastActivity <= new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23, 59, 59, 999);
    },
  });

  const revokeSession = async (sessionId: string, isCurrent: boolean) => {
    if (isCurrent) {
      const confirmed = confirm(
        t('security.sessions.confirmLogout')
      );
      if (!confirmed) return;
    }

    try {
      setRevoking(sessionId);
      const result = await revokeSessionAction(sessionId);

      if (!result.success) {
        throw new Error(result.message);
      }

      if (result.is_current) {
        toast.success(t('security.sessions.messages.loggingOut'));
        // Redirect to login after a short delay
        setTimeout(() => {
          window.location.href = '/auth/msp/signin';
        }, 1000);
      } else {
        toast.success(t('security.sessions.messages.revoked'));
        await fetchSessions();
      }
    } catch (error) {
      handleError(error, t('security.sessions.messages.revokeFailed', {
        defaultValue: 'Failed to revoke session',
      }));
    } finally {
      setRevoking(null);
    }
  };

  const getDeviceIcon = (deviceType: string | null) => {
    switch (deviceType) {
      case 'mobile':
        return <Smartphone className="h-5 w-5" />;
      case 'tablet':
        return <Tablet className="h-5 w-5" />;
      default:
        return <Monitor className="h-5 w-5" />;
    }
  };

  const getLoginMethodBadge = (method: string | null) => {
    if (!method) return null;

    const variants: Record<string, 'default' | 'secondary'> = { credentials: 'default', google: 'secondary', microsoft: 'secondary' };

    return (
      <Badge variant={variants[method] ?? 'outline'} className="text-xs">
        {loginMethodLabel(method)}
      </Badge>
    );
  };

  const getUserTypeBadge = (userType: string) => {
    const isInternal = userType === 'internal';
    // Only internal and client users hold sessions; any other type is shown as-is rather than mislabelled.
    const label = isInternal
      ? t('security.sessions.userTypes.internal')
      : userType === 'client'
        ? t('security.sessions.userTypes.client')
        : userType;
    return (
      <Badge variant={isInternal ? 'default' : 'secondary'} className="text-xs">
        {label}
      </Badge>
    );
  };

  if (loading) {
    return (
      <SettingsSection wide title={t('security.sessions.title')} description={t('security.sessions.description')}>
        <p className="text-sm text-muted-foreground">
          {t('security.sessions.emptyState.loading')}
        </p>
      </SettingsSection>
    );
  }

  const totalUsers = new Set(sessions.map(s => s.user_id)).size;

  return (
    <SettingsSection
      wide
      title={t('security.sessions.title')}
      description={(
        <>
          {t('security.sessions.description')}
          <span className="mt-title block">
            {t('security.sessions.subtitle', {
              count: sessions.length,
              sessionCount: sessions.length,
              userCount: totalUsers,
            })}
          </span>
        </>
      )}
    >
      <ListFilterToolbar controller={list} />

      {list.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {list.isFiltered ? t('security.sessions.emptyState.noMatch') : t('security.sessions.emptyState.noSessions')}
        </p>
      ) : (
        <div className="space-y-field">
          {list.rows.map((session) => (
            <div
              key={session.session_id}
              className={`border rounded-lg p-tile ${
                session.is_current ? 'border-primary bg-primary/5' : ''
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-toolbar">
                <div className="flex items-start space-x-toolbar flex-1">
                  <div className="mt-fact">
                    {getDeviceIcon(session.device_type)}
                  </div>
                  <div className="flex-1 min-w-0">
                    {/* User information */}
                    <div className="mb-head pb-line border-b">
                      <div className="flex items-center gap-toolbar flex-wrap mb-fact">
                        <User className="h-4 w-4 text-muted-foreground" />
                        <span className="font-semibold">{session.user_name}</span>
                        {getUserTypeBadge(session.user_type)}
                        {session.is_current && (
                          <Badge variant="default" className="text-xs">
                            {t('security.sessions.session.yourSession')}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-toolbar text-sm text-muted-foreground">
                        <Mail className="h-3.5 w-3.5" />
                        <span>{session.user_email}</span>
                      </div>
                    </div>

                    {/* Device information */}
                    <div className="flex items-center gap-toolbar flex-wrap mb-head">
                      <h4 className="font-medium">
                        {session.device_name || t('security.sessions.session.unknownDevice')}
                      </h4>
                      {getLoginMethodBadge(session.login_method)}
                    </div>

                    <div className="mt-head space-y-fact text-sm text-muted-foreground">
                      {session.ip_address && (
                        <div className="flex items-center gap-toolbar">
                          <Globe className="h-3.5 w-3.5" />
                          <span>{session.ip_address}</span>
                        </div>
                      )}

                      {session.location_data && (session.location_data.city || session.location_data.country) && (
                        <div className="flex items-center gap-toolbar">
                          <MapPin className="h-3.5 w-3.5" />
                          <span>
                            {[session.location_data.city, session.location_data.country]
                              .filter(Boolean)
                              .join(', ')}
                          </span>
                        </div>
                      )}

                      <div className="flex items-center gap-toolbar">
                        <Clock className="h-3.5 w-3.5" />
                        <span>
                          {t('security.sessions.session.lastActive', {
                            time: formatRelativeTime(session.last_activity_at),
                          })}
                        </span>
                      </div>
                    </div>

                    {session.login_method && ['google', 'microsoft'].includes(session.login_method) && !session.is_current && (
                      <div className="mt-head flex items-start gap-toolbar text-xs text-amber-600">
                        <AlertTriangle className="h-3.5 w-3.5 mt-title flex-shrink-0" />
                        <span>
                          {t('security.sessions.oauthWarning', { provider: session.login_method === 'google' ? 'Google' : 'Microsoft' })}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <Button
                  id={`revoke-session-${session.session_id}`}
                  variant="ghost"
                  size="sm"
                  onClick={() => revokeSession(session.session_id, session.is_current)}
                  disabled={revoking === session.session_id}
                >
                  <LogOut className="h-4 w-4" />
                  {revoking === session.session_id
                    ? t('security.sessions.session.revoking')
                    : session.is_current
                    ? t('security.sessions.session.logout')
                    : t('security.sessions.session.revoke')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
