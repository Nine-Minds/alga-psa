'use client';

import Link from 'next/link';
import { MessageCircle } from 'lucide-react';

import type { SurveyResponseListItem } from '@alga-psa/types';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

type ResponsesListProps = {
  responses: SurveyResponseListItem[];
};

export default function ResponsesList({ responses }: ResponsesListProps) {
  const { t } = useTranslation('msp/surveys');

  return (
    <Card className="border-border-200 shadow-sm">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base font-semibold text-text-900">
          {t('dashboard.responsesList.title', { defaultValue: 'Recent responses' })}
        </CardTitle>
        <div className="rounded-lg bg-primary-500/10 p-toolbar shadow-sm">
          <MessageCircle className="h-4 w-4 text-primary-500" />
        </div>
      </CardHeader>
      <CardContent className="mt-head">
        <ResponsesTable responses={responses} />
      </CardContent>
    </Card>
  );
}

/** The responses themselves, or what stands in their place; for a page that brings its own card. */
export function ResponsesTable({ responses }: ResponsesListProps) {
  const { t } = useTranslation('msp/surveys');
  const { formatDate } = useFormatters();

  return responses.length === 0 ? (
    <div className="flex h-40 flex-col items-center justify-center gap-block rounded-lg bg-gradient-to-br from-primary-500/5 to-transparent p-tile">
      <div className="rounded-full bg-primary-500/15 p-field">
        <MessageCircle className="h-6 w-6 text-primary-500" />
      </div>
      <p className="text-center text-sm font-medium text-text-600">
        {t('dashboard.responsesList.emptyTitle', {
          defaultValue: 'No survey responses available yet.',
        })}
      </p>
      <p className="text-center text-xs text-text-500">
        {t('dashboard.responsesList.emptyDescription', {
          defaultValue: 'Encourage customers to provide feedback to populate this view.',
        })}
      </p>
    </div>
  ) : (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-[140px]">
              {t('dashboard.responsesList.table.submitted', { defaultValue: 'Submitted' })}
            </TableHead>
            <TableHead>{t('dashboard.responsesList.table.client', { defaultValue: 'Client' })}</TableHead>
            <TableHead>{t('dashboard.responsesList.table.technician', { defaultValue: 'Technician' })}</TableHead>
            <TableHead>{t('dashboard.responsesList.table.rating', { defaultValue: 'Rating' })}</TableHead>
            <TableHead>{t('dashboard.responsesList.table.comment', { defaultValue: 'Comment' })}</TableHead>
            <TableHead className="text-right">
              {t('dashboard.responsesList.table.subject', { defaultValue: 'Ticket / project' })}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {responses.map((response) => (
            <TableRow key={response.responseId}>
              <TableCell className="text-sm text-muted-foreground">
                {formatDate(response.submittedAt, { dateStyle: 'medium', timeStyle: 'short' })}
              </TableCell>
              <TableCell className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                {response.clientName ??
                  t('dashboard.responsesList.fallbacks.unknownClient', {
                    defaultValue: 'Unknown client',
                  })}
                {response.contactName && (
                  <span className="block text-xs text-muted-foreground">
                    {response.contactName}
                  </span>
                )}
              </TableCell>
              <TableCell className="text-sm text-muted-foreground">
                {response.technicianName ??
                  t('dashboard.responsesList.fallbacks.unassigned', {
                    defaultValue: 'Unassigned',
                  })}
              </TableCell>
              <TableCell>
                <Badge className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-transparent">
                  {response.rating} ★
                </Badge>
              </TableCell>
              <TableCell className="max-w-[240px]">
                {response.comment ? (
                  <span className="line-clamp-2 text-sm text-[rgb(var(--color-text-700))]">{response.comment}</span>
                ) : (
                  <span className="text-sm italic text-muted-foreground">
                    {t('dashboard.responsesList.fallbacks.noComment', {
                      defaultValue: 'No comment',
                    })}
                  </span>
                )}
                {/* The rest of the designed form, in one compact line. */}
                {response.answers?.length ? (
                  <span className="mt-fact block text-xs text-muted-foreground">
                    {response.answers
                      .map((answer) => `${answer.label}: ${answer.value}`)
                      .join(' · ')}
                  </span>
                ) : null}
              </TableCell>
              <TableCell className="text-right text-sm">
                <Link
                  href={response.projectId ? `/msp/projects/${response.projectId}` : `/msp/tickets/${response.ticketId}`}
                  className="text-primary-600 hover:text-primary-700 hover:underline"
                >
                  {response.projectId ? (response.projectNumber ?? response.projectId.slice(0, 7)) : (response.ticketNumber ?? response.ticketId?.slice(0, 7) ?? '—')}
                </Link>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
