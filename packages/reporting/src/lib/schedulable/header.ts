import { findReport } from '../../catalog/reportCatalog';
import { findSchedulableReport, type SchedulableReportMeta } from './catalog';
import type { ReportRunContext, Translate } from './runtime';

function titleOf(report: SchedulableReportMeta, t: Translate): string {
  return t(report.titleKey, { defaultValue: report.titleDefault });
}

/** The window line under the title, matching the hub's own subtitle. */
export function describeWindow(context: ReportRunContext, report: SchedulableReportMeta): string {
  if (context.month) {
    return context.t('scheduledReports.window.month', { defaultValue: 'Month {{month}}', month: context.month });
  }
  if (!context.range) {
    const catalog = findReport(report.reportId);
    return context.t(catalog?.fixedWindowKey ?? 'reportsPage.dateRange.allActiveProjects', {
      defaultValue: catalog?.fixedWindowDefault ?? 'All active projects, life-to-date',
    });
  }
  return context.t('reportsPage.dateRange.customRange', {
    defaultValue: '{{start}} to {{end}}',
    start: context.range.from,
    end: context.range.to,
  });
}

export function reportDocumentHeader(reportId: string, context: ReportRunContext): { title: string; subtitle: string; locale: string } {
  const report = findSchedulableReport(reportId)!;
  return { title: titleOf(report, context.t), subtitle: describeWindow(context, report), locale: context.locale };
}
