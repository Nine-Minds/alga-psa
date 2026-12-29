export const widgetKinds = ['open', 'closed', 'hours', 'payments', 'queue', 'boards', 'pipeline'] as const;
export type WidgetKind = typeof widgetKinds[number];
export const periods = [1, 7, 30, 90] as const;
export type Period = typeof periods[number];

export interface Widget {
  kind: WidgetKind;
  width: number;
  height: number;
}

export interface Layout {
  widgets: Widget[];
  days: Period;
  myTickets: boolean;
}

export interface ViewInput {
  id?: string;
  name: string;
  shared: boolean;
  layout: Layout;
}

export interface DashboardView extends ViewInput {
  id: string;
  owned: boolean;
  owner: string;
}

export function makeWidget(kind: WidgetKind): Widget {
  const large = kind === 'queue' || kind === 'boards' || kind === 'pipeline';
  return { kind, width: kind === 'queue' ? 2 : 1, height: large ? 2 : 1 };
}

export const overview: Layout = { widgets: widgetKinds.map(makeWidget), days: 7, myTickets: false };

export interface DashboardData {
  open?: { count: number; overdue: number; unassigned: number };
  closed?: number;
  queue?: Array<{ id: string; number: string; title: string; due: string | null; overdue: boolean }>;
  boards?: Array<{ name: string | null; count: number }>;
  hours?: number;
  payments?: Array<{ currency: string; cents: number }>;
  pipeline?: Array<{ stage: string; count: number }>;
}

export interface DashboardSnapshot {
  views: DashboardView[];
  selectedId: string;
  available: WidgetKind[];
  data: DashboardData;
  asOf: string;
}
