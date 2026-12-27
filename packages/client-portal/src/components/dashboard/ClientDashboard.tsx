'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import {
  getDashboardMetrics,
  getMyAppointmentRequests,
  getRecentActivity,
  listClientAssets,
  type RecentActivity,
  type RecentActivityType,
  type DashboardMetrics,
} from '@alga-psa/client-portal/actions';
import type { Asset, AssetStatusKind, ProductCode } from '@alga-psa/types';
import { RequestAppointmentModal } from '../appointments/RequestAppointmentModal';
import { ClientAddTicket } from '../tickets/ClientAddTicket';
import { PrepaidHoursCard } from './PrepaidHoursCard';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import {
  Calendar,
  Clock,
  MessageSquare,
  Layers,
  Monitor,
  ArrowRight,
  Receipt,
  Wrench,
  Server,
  Smartphone,
  Printer,
  Network,
  HardDrive,
  Activity as ActivityIcon,
  PlusCircle,
  LayoutTemplate,
  FileSignature,
} from 'lucide-react';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { toBrowserDate } from '../appointments/dateUtils';
import type { AppointmentSummary } from '../appointments/types';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useBranding } from '@alga-psa/tenancy/components';
import type { PortalHeroGradient } from '@alga-psa/tenancy/actions';
import { Badge } from '@alga-psa/ui/components/Badge';
import { portalAssetStatusLabel, portalAssetStatusVariant } from '../assets/portalAssetStatus';

type TranslateFn = ReturnType<typeof useTranslation>['t'];

const isReturnedActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

function activityVisuals(type: RecentActivity['type']): {
  Icon: React.ComponentType<{ className?: string }>;
  iconBg: string;
  iconText: string;
} {
  switch (type) {
    case 'invoice':
      return {
        Icon: Receipt,
        iconBg: 'bg-amber-50',
        iconText: 'text-amber-600',
      };
    case 'asset':
      return {
        Icon: Wrench,
        iconBg: 'bg-emerald-50',
        iconText: 'text-emerald-600',
      };
    case 'quote':
      return {
        Icon: FileSignature,
        iconBg: 'bg-violet-50',
        iconText: 'text-violet-600',
      };
    case 'project':
      return {
        Icon: Layers,
        iconBg: 'bg-sky-50',
        iconText: 'text-sky-600',
      };
    case 'service_request':
      return {
        Icon: LayoutTemplate,
        iconBg: 'bg-indigo-50',
        iconText: 'text-indigo-600',
      };
    case 'appointment':
      return {
        Icon: Calendar,
        iconBg: 'bg-cyan-50',
        iconText: 'text-cyan-600',
      };
    case 'ticket':
    default:
      return {
        Icon: MessageSquare,
        iconBg: 'bg-[rgb(var(--color-primary-50))]',
        iconText: 'text-[rgb(var(--color-primary-600))]',
      };
  }
}

/**
 * Optional translated description for an activity row
 * (`descriptions.<type>.<status>`), used when the server sends none. Only
 * `service_request.failed` defines one; other rows resolve to '' and render
 * no description line.
 */
function activityDescriptionKey(activity: RecentActivity): string {
  return `dashboard.activity.descriptions.${activity.type}.${activity.status}`;
}

/**
 * Resolve the i18n key for an activity row. Some types have status-specific
 * variants (`quote.accepted`, `appointment.declined`); fall back to the
 * type-only key when the status doesn't have a dedicated translation.
 *
 * For types with status variants the locale uses a nested object shape
 * (`titles.quote.{sent,accepted,…,_default}`); the type-only types
 * (`ticket`, `invoice`, `asset`, `project`) keep a flat string.
 */
function activityTitleKey(activity: RecentActivity): string {
  const validStatusByType: Partial<Record<RecentActivityType, ReadonlySet<string>>> = {
    quote: new Set(['sent', 'accepted', 'rejected', 'expired']),
    service_request: new Set(['pending', 'succeeded', 'failed', 'cancelled']),
    appointment: new Set(['pending', 'approved', 'declined', 'cancelled']),
  };
  const allowed = validStatusByType[activity.type];
  if (allowed) {
    if (activity.status && allowed.has(activity.status)) {
      return `dashboard.activity.titles.${activity.type}.${activity.status}`;
    }
    return `dashboard.activity.titles.${activity.type}._default`;
  }
  return `dashboard.activity.titles.${activity.type}`;
}

function deviceIcon(type: Asset['asset_type']): React.ComponentType<{ className?: string }> {
  switch (type) {
    case 'workstation':
      return Monitor;
    case 'server':
      return Server;
    case 'mobile_device':
      return Smartphone;
    case 'printer':
      return Printer;
    case 'network_device':
      return Network;
    default:
      return HardDrive;
  }
}

// Pick black or white text based on the average luminance of the selected hero
// gradient. The endpoint is either primary-700 (legacy) or secondary-500.
function useHeroTextColor(gradientMode: PortalHeroGradient): 'black' | 'white' {
  const [color, setColor] = useState<'black' | 'white'>('white');

  useEffect(() => {
    const compute = () => {
      const styles = getComputedStyle(document.documentElement);
      const parse = (name: string) =>
        styles.getPropertyValue(name).trim().split(/\s+/).map(Number);
      const relLum = ([r, g, b]: number[]) => {
        const lin = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      const start = parse('--color-primary-500');
      const end = parse(
        gradientMode === 'primary-secondary'
          ? '--color-secondary-500'
          : '--color-primary-700',
      );
      if (start.length !== 3 || end.length !== 3 || [...start, ...end].some(Number.isNaN)) return;
      const avg = (relLum(start) + relLum(end)) / 2;
      setColor(avg > 0.5 ? 'black' : 'white');
    };
    compute();
    const observer = new MutationObserver(compute);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [gradientMode]);

  return color;
}

function getGreeting(t: TranslateFn): string {
  const hour = new Date().getHours();
  if (hour < 12) return t('dashboard.greeting.morning', 'Good morning');
  if (hour < 18) return t('dashboard.greeting.afternoon', 'Good afternoon');
  return t('dashboard.greeting.evening', 'Good evening');
}

type FormatDate = (date: Date | string, options?: Intl.DateTimeFormatOptions) => string;

function timeAgo(
  value: string | Date | null | undefined,
  t: TranslateFn,
  formatDate: FormatDate,
): string {
  if (!value) return '';
  const dt = value instanceof Date ? value : new Date(value);
  if (isNaN(dt.getTime())) return '';
  const diff = Date.now() - dt.getTime();
  if (diff < 60_000) return t('dashboard.timeAgo.justNow', 'just now');
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return t('dashboard.timeAgo.minutes', { defaultValue: '{{count}} min ago', count: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t('dashboard.timeAgo.hours', { defaultValue: '{{count}} h ago', count: hrs });
  const days = Math.floor(hrs / 24);
  if (days < 7) return t('dashboard.timeAgo.days', { defaultValue: '{{count}}d ago', count: days });
  // Older activity falls back to an absolute date: digits follow the portal
  // client's country, never the reading language.
  return formatDate(dt, { year: 'numeric', month: '2-digit', day: '2-digit' });
}

const DASHBOARD_PREVIEW_DEVICES = 4;
const DASHBOARD_PREVIEW_APPOINTMENTS = 3;

export function ClientDashboard({
  productCode = 'psa',
  appointmentsEnabled = true,
}: {
  productCode?: ProductCode;
  appointmentsEnabled?: boolean;
} = {}) {
  const { t, i18n } = useTranslation('client-portal');
  const { branding } = useBranding();
  const portalHeroGradient = branding?.portalHeroGradient ?? 'primary-shades';
  const heroGradientEnd = portalHeroGradient === 'primary-secondary'
    ? '--color-secondary-500'
    : '--color-primary-700';
  const isAlgaDeskPortal = productCode === 'algadesk';
  const locale = i18n.language || undefined;
  const { formatDate } = useFormatters();
  const heroTextColor = useHeroTextColor(portalHeroGradient);
  const heroTextClass = heroTextColor === 'black' ? 'text-black' : 'text-white';
  const heroTextMutedClass = heroTextColor === 'black' ? 'text-black/70' : 'text-white/80';
  const heroTextSubtleClass = heroTextColor === 'black' ? 'text-black/75' : 'text-white/85';
  const [isAppointmentModalOpen, setIsAppointmentModalOpen] = useState(false);
  const [isTicketModalOpen, setIsTicketModalOpen] = useState(false);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [upcomingAppointments, setUpcomingAppointments] = useState<AppointmentSummary[]>([]);
  const [recentActivities, setActivities] = useState<RecentActivity[]>([]);
  const activities = recentActivities.filter((entry) => metrics?.canReadBilling || (entry.type !== 'invoice' && entry.type !== 'quote'));
  const [devices, setDevices] = useState<Asset[]>([]);
  const [deviceTotal, setDeviceTotal] = useState(0);
  /**
   * The registry kind and label for each status the client's devices are in.
   * Without it the widget guessed the tone from the builtin slugs alone, so a
   * tenant's own deployable status read amber here and green on the devices
   * page.
   */
  const [deviceStatuses, setDeviceStatuses] = useState<Map<string, { label: string; kind: AssetStatusKind }>>(new Map());
  const [firstName, setFirstName] = useState<string>('');
  const [error, setError] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fetchDashboardData = useCallback(async () => {
    setError(false);
    setErrorMessage(null);
    try {
      if (isAlgaDeskPortal) {
        const [user, metricsData, activityData] = await Promise.all([
          getCurrentUser(),
          getDashboardMetrics(),
          getRecentActivity().catch(() => [] as RecentActivity[]),
        ]);
        if (isReturnedActionError(metricsData)) {
          setErrorMessage(getErrorMessage(metricsData));
          setError(true);
          return;
        }
        setFirstName(user?.first_name || '');
        setMetrics(metricsData);
        setUpcomingAppointments([]);
        setActivities(isReturnedActionError(activityData) ? [] : (activityData || []).filter((activity) => activity.type === 'ticket'));
        setDevices([]);
        setDeviceTotal(0);
        setDeviceStatuses(new Map());
        return;
      }

      const [user, metricsData, appointmentsResult, activityData, devicesData] = await Promise.all([
        getCurrentUser(),
        getDashboardMetrics(),
        appointmentsEnabled
          ? getMyAppointmentRequests({ status: 'approved' })
          : Promise.resolve({ success: true, data: [] }),
        getRecentActivity().catch(() => [] as RecentActivity[]),
        listClientAssets({ limit: DASHBOARD_PREVIEW_DEVICES }).catch(() => null),
      ]);
      if (isReturnedActionError(metricsData)) {
        setErrorMessage(getErrorMessage(metricsData));
        setError(true);
        return;
      }
      setFirstName(user?.first_name || '');
      setMetrics(metricsData);

      if (appointmentsResult.success && appointmentsResult.data) {
        // Action returns IAppointmentRequest joined with service_name (joined column
        // not on the typed return).
        setUpcomingAppointments(appointmentsResult.data as unknown as AppointmentSummary[]);
      } else {
        setUpcomingAppointments([]);
      }

      setActivities(isReturnedActionError(activityData) ? [] : activityData || []);
      if (!devicesData || isReturnedActionError(devicesData)) {
        setDevices([]);
        setDeviceTotal(0);
        setDeviceStatuses(new Map());
      } else {
        setDevices(devicesData.assets ?? []);
        setDeviceTotal(devicesData.total ?? 0);
        setDeviceStatuses(new Map(
          (devicesData.by_status ?? []).map((summary) => [summary.slug, { label: summary.label, kind: summary.kind }]),
        ));
      }
    } catch (err) {
      console.error('Error loading dashboard:', err);
      setErrorMessage(null);
      setError(true);
    }
  }, [appointmentsEnabled, isAlgaDeskPortal]);

  useEffect(() => {
    fetchDashboardData();
  }, [fetchDashboardData]);

  const nextAppointmentLabel = useMemo(() => {
    const next = upcomingAppointments[0];
    if (!next) return null;
    const dt = toBrowserDate(next.requested_date, next.requested_time, next.requester_timezone);
    if (!dt) return null;
    const today = new Date();
    const sameDay = dt.toDateString() === today.toDateString();
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const isTomorrow = dt.toDateString() === tomorrow.toDateString();
    if (sameDay) return t('dashboard.nextToday', 'Today');
    if (isTomorrow) return t('dashboard.nextTomorrow', 'Tomorrow');
    return dt.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  }, [upcomingAppointments, t, locale]);

  if (error) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent className="pt-card-y">
            <div className="text-center text-[rgb(var(--color-text-700))]">
              <p>{errorMessage || t('dashboard.error')}</p>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!metrics) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent className="pt-card-y">
            <div className="text-center text-[rgb(var(--color-text-700))]">
              <p>{t('dashboard.loading')}</p>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const greeting = getGreeting(t);

  interface KpiCard {
    id: string;
    label: string;
    value: number;
    icon: React.ComponentType<{ className?: string }>;
    href: string;
    hint: string;
    description: string;
    action?: {
      id: string;
      label: string;
      onClick: () => void;
    };
  }

  const kpiCards: KpiCard[] = [
    {
      id: 'open-tickets',
      label: t('dashboard.metrics.openTickets'),
      value: metrics.openTickets ?? 0,
      icon: MessageSquare,
      href: '/client-portal/tickets',
      hint: t('dashboard.metrics.openTicketsHint', 'Active support'),
      description: t(
        'dashboard.metrics.openTicketsDescription',
        'Support tickets we are still working on.',
      ),
      action: {
        id: 'kpi-open-tickets-create',
        label: t('dashboard.quickActions.createTicket', 'Create ticket'),
        onClick: () => setIsTicketModalOpen(true),
      },
    },
    ...(!isAlgaDeskPortal
      ? [
          {
            id: 'active-projects',
            label: t('dashboard.metrics.activeProjects'),
            value: metrics.activeProjects ?? 0,
            icon: Layers,
            href: '/client-portal/projects',
            hint: t('dashboard.metrics.activeProjectsHint', 'In progress'),
            description: t(
              'dashboard.metrics.activeProjectsDescription',
              'Projects we are delivering for your team.',
            ),
          },
          {
            id: 'service-requests',
            label: t('dashboard.metrics.serviceRequests', 'Service requests'),
            value: metrics.serviceRequests ?? 0,
            icon: LayoutTemplate,
            href: '/client-portal/request-services',
            hint: t('dashboard.metrics.serviceRequestsHint', 'Total submissions'),
            description: t(
              'dashboard.metrics.serviceRequestsDescription',
              'Structured requests you have submitted from the catalog.',
            ),
          },
          ...(appointmentsEnabled
            ? [{
                id: 'upcoming-visits',
                label: t('dashboard.metrics.upcomingVisits', 'Upcoming visits'),
                value: upcomingAppointments.length,
                icon: Calendar,
                href: '/client-portal/appointments',
                hint: nextAppointmentLabel
                  ? t('dashboard.metrics.nextLabel', { defaultValue: 'Next: {{when}}', when: nextAppointmentLabel })
                  : t('dashboard.metrics.noneScheduled', 'None scheduled'),
                description: t(
                  'dashboard.metrics.upcomingVisitsDescription',
                  'Scheduled appointments with our technicians.',
                ),
                action: {
                  id: 'kpi-upcoming-visits-request',
                  label: t('dashboard.quickActions.requestAppointment', 'Request appointment'),
                  onClick: () => setIsAppointmentModalOpen(true),
                },
              }]
            : []),
          {
            id: 'active-devices',
            label: t('dashboard.metrics.activeDevices', 'Active devices'),
            value: metrics.activeAssets ?? 0,
            icon: Monitor,
            href: '/client-portal/devices',
            hint: t('dashboard.metrics.deviceStatusHint', 'Managed endpoints'),
            description: t(
              'dashboard.metrics.activeDevicesDescription',
              'Endpoints we currently manage and monitor.',
            ),
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      {/* Welcome Hero */}
      {/* Text color is computed from the gradient's luminance (see
          useHeroTextColor) so it tracks the actual background, not the theme. */}
      <div
        className="relative overflow-hidden rounded-2xl px-8 py-7 shadow-sm"
        style={{
          background: `linear-gradient(90deg, rgb(var(--color-primary-500)), rgb(var(${heroGradientEnd})))`,
        }}
      >
        <div className="max-w-2xl">
          <div className={`text-xs font-medium uppercase tracking-wider ${heroTextMutedClass}`}>
            {t('dashboard.welcomeBack', 'Welcome back')}
          </div>
          <h2 className={`mt-1 text-2xl font-semibold ${heroTextClass}`} style={{ color: heroTextColor }}>
            {greeting}{firstName ? `, ${firstName}` : ''}! <span aria-hidden>👋</span>
          </h2>
          <p className={`mt-2 text-sm ${heroTextSubtleClass}`}>
            {t('dashboard.heroSubtitle', "Here's a snapshot of your IT support activity. Our team is standing by to help you stay productive.")}
          </p>
        </div>
      </div>

      {/* KPI Cards */}
      <div className={
        isAlgaDeskPortal
          ? 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3'
          : appointmentsEnabled
            ? 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5'
            : 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4'
      }>
        {kpiCards.map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.id}
              className="group flex flex-col rounded-xl border border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-card))] p-5 transition-shadow card-elevated card-elevated-hover"
            >
              {/* Link wraps just the metric area so clicks on the action Button below
                  don't bubble up and trigger the card's navigation. */}
              <Link href={card.href} className="flex-1 block">
                <div className="flex items-start justify-between">
                  <div className="text-sm font-medium text-[rgb(var(--color-text-600))]">
                    {card.label}
                  </div>
                  <Icon className="h-4 w-4 text-[rgb(var(--color-text-500))] group-hover:text-[rgb(var(--color-primary-500))]" />
                </div>
                <div className="mt-3 text-3xl font-semibold text-[rgb(var(--color-text-900))]">
                  {card.value}
                </div>
                <div className="mt-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {card.hint}
                </div>
                <p className="mt-1 text-xs leading-snug text-[rgb(var(--color-text-500))]">
                  {card.description}
                </p>
              </Link>

              {card.action && (
                <div className="mt-4 pt-3 border-t border-[rgb(var(--color-border-100))]">
                  <Button
                    id={card.action.id}
                    variant="default"
                    size="sm"
                    className="w-full"
                    onClick={card.action.onClick}
                  >
                    <PlusCircle className="mr-2 h-4 w-4" />
                    {card.action.label}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Prepaid hours widget: self-gating on feature flag + billing access + bucket lines */}
      {!isAlgaDeskPortal && metrics.canReadBilling && <PrepaidHoursCard />}

      {/* Activity + side rail (Schedule + Devices) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
        {/* Recent activity timeline */}
        <Card className={isAlgaDeskPortal ? 'bg-[rgb(var(--color-card))] lg:col-span-4' : 'bg-[rgb(var(--color-card))] lg:col-span-3'}>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <ActivityIcon className="h-4 w-4 text-[rgb(var(--color-primary-500))]" />
                  <CardTitle>{t('dashboard.activity.title', 'Recent activity')}</CardTitle>
                </div>
                <div className="mt-0.5 text-xs text-[rgb(var(--color-text-500))]">
                  {activities.length > 0
                    ? t('dashboard.activity.subtitle', 'Latest updates across your account')
                    : t('dashboard.activity.empty', 'No recent activity yet')}
                </div>
              </div>
              <Link
                href="/client-portal/tickets"
                className="inline-flex items-center gap-1 text-xs font-medium text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-600))]"
              >
                {t('dashboard.activity.viewTickets', 'View all tickets')}
                <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {activities.length === 0 ? (
              <div className="px-6 pb-6 text-sm text-[rgb(var(--color-text-500))]">
                {isAlgaDeskPortal || !metrics.canReadBilling
                  ? t('dashboard.activity.algadeskEmptyHint', 'When tickets are updated, you will see them here.')
                  : t('dashboard.activity.emptyHint', 'When tickets are updated or invoices arrive, you will see them here.')}
              </div>
            ) : (
              <ol className="relative space-y-0">
                {activities.map((activity, idx) => {
                  const visuals = activityVisuals(activity.type);
                  const Icon = visuals.Icon;
                  return (
                    <li
                      key={`${activity.type}-${idx}`}
                      className="flex gap-3 px-6 py-3 border-b border-[rgb(var(--color-border-100))] last:border-0"
                    >
                      <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full ${visuals.iconBg}`}>
                        <Icon className={`h-4 w-4 ${visuals.iconText}`} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <div className="text-sm font-medium text-[rgb(var(--color-text-900))] truncate">
                            {t(activityTitleKey(activity), {
                              defaultValue: activity.title,
                              name: activity.name ?? activity.title,
                            })}
                          </div>
                          <div className="text-xs text-[rgb(var(--color-text-500))] flex-shrink-0">
                            {timeAgo(activity.timestamp, t, formatDate)}
                          </div>
                        </div>
                        {(() => {
                          const description =
                            activity.description ||
                            t(activityDescriptionKey(activity), { defaultValue: '' });
                          return description ? (
                            <div className="mt-0.5 text-xs text-[rgb(var(--color-text-600))] line-clamp-2">
                              {description}
                            </div>
                          ) : null;
                        })()}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </CardContent>
        </Card>

        {/* Side rail: Schedule + Devices stacked */}
        {!isAlgaDeskPortal && (
        <div className="lg:col-span-1 space-y-4">
        {appointmentsEnabled && (
        <Card className="bg-[rgb(var(--color-card))]">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
              <CardTitle>{t('dashboard.appointments.title')}</CardTitle>
            </div>
            <div className="mt-0.5 text-xs text-[rgb(var(--color-text-500))]">
              {upcomingAppointments.length > 0
                ? t('dashboard.appointments.countLabel', { defaultValue: '{{count}} upcoming', count: upcomingAppointments.length })
                : t('dashboard.appointments.noUpcomingShort', 'Nothing on the calendar')}
            </div>
          </CardHeader>
          <CardContent>
            {upcomingAppointments.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-600))]">
                {t('dashboard.appointments.noUpcoming')}
              </p>
            ) : (
              <div className="space-y-2">
                {upcomingAppointments.slice(0, DASHBOARD_PREVIEW_APPOINTMENTS).map((appointment) => {
                  const dt = toBrowserDate(
                    appointment.requested_date,
                    appointment.requested_time,
                    appointment.requester_timezone,
                  );
                  return (
                    <div
                      key={appointment.appointment_request_id}
                      className="flex gap-2 rounded-md border border-[rgb(var(--color-border-100))] p-2 hover:border-[rgb(var(--color-primary-300))] transition-colors"
                    >
                      <div className="chip-primary flex w-12 flex-col items-center justify-center rounded py-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider">
                          {dt ? dt.toLocaleDateString(locale, { month: 'short' }) : '—'}
                        </div>
                        <div className="text-lg font-semibold leading-none">
                          {dt ? dt.getDate() : '—'}
                        </div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-[rgb(var(--color-text-900))]">
                          {appointment.service_name}
                        </div>
                        <div className="mt-1 flex items-center gap-1 text-xs text-[rgb(var(--color-text-600))]">
                          <Clock className="h-3 w-3" />
                          {dt
                            ? formatDate(dt, { hour: '2-digit', minute: '2-digit' })
                            : t('account.notAvailable', { defaultValue: 'N/A' })}
                          <span>· {appointment.requested_duration}m</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {upcomingAppointments.length > 0 && (
              <div className="mt-3">
                <Link
                  href="/client-portal/appointments"
                  className="block text-center text-xs font-medium text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-600))]"
                >
                  {t('dashboard.appointments.viewAll')}
                </Link>
              </div>
            )}
          </CardContent>
        </Card>
        )}

        {/* Devices preview */}
        <Card className="bg-[rgb(var(--color-card))]">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
                <CardTitle>{t('dashboard.devices.title', 'Your devices')}</CardTitle>
              </div>
              <Link
                href="/client-portal/devices"
                className="text-xs font-medium text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-600))]"
              >
                {t('dashboard.devices.viewAll', 'View all')}
              </Link>
            </div>
            <div className="mt-0.5 text-xs text-[rgb(var(--color-text-500))]">
              {deviceTotal > 0
                ? t('dashboard.devices.countLabel', { defaultValue: '{{count}} managed', count: deviceTotal })
                : t('dashboard.devices.emptyShort', 'No devices yet')}
            </div>
          </CardHeader>
          <CardContent>
            {devices.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-600))]">
                {t('dashboard.devices.emptyBody', 'Devices your provider manages will appear here.')}
              </p>
            ) : (
              <ul className="space-y-2">
                {devices.slice(0, DASHBOARD_PREVIEW_DEVICES).map((d) => {
                  const statusRow = d.status ? deviceStatuses.get(d.status) : undefined;
                  const Icon = deviceIcon(d.asset_type);
                  return (
                    <li
                      key={d.asset_id}
                      className="flex items-center gap-2 rounded-md border border-[rgb(var(--color-border-100))] p-2"
                    >
                      <Icon className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-text-500))]" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-[rgb(var(--color-text-900))]">
                          {d.name}
                        </div>
                        {d.serial_number && (
                          <div className="truncate text-xs text-[rgb(var(--color-text-500))]">
                            {d.serial_number}
                          </div>
                        )}
                      </div>
                      {/* F021: the widget called every slug that was not
                          `inactive` "Active", so a device the MSP put in a
                          custom status contradicted its own details panel. It
                          reads the slug through the same helper as the device
                          list now. */}
                      <Badge variant={portalAssetStatusVariant(d.status, statusRow?.kind)}>
                        {portalAssetStatusLabel(t, d.status, statusRow?.label)}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
        </div>
        )}
      </div>

      {!isAlgaDeskPortal && appointmentsEnabled && (
      <RequestAppointmentModal
        open={isAppointmentModalOpen}
        onOpenChange={setIsAppointmentModalOpen}
        onAppointmentRequested={fetchDashboardData}
      />
      )}

      <ClientAddTicket
        open={isTicketModalOpen}
        onOpenChange={setIsTicketModalOpen}
        onTicketAdded={fetchDashboardData}
      />
    </div>
  );
}
