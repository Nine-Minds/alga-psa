import type { EmailLogFilters } from '@alga-psa/email/actions';
import { choiceParam, dateParam, textParam, type ListParams, type ListState } from '@alga-psa/ui/lib/listAddress';

/** What the page and the client agree on, so that the server loads the rows the list then asks for. */
export interface EmailLogValues {
  ticketNumber: string;
  status: '' | 'sent' | 'failed';
  startDate: string;
  endDate: string;
}

export const EMAIL_LOG_PARAMS: ListParams<EmailLogValues> = {
  ticketNumber: textParam,
  status: choiceParam(['', 'sent', 'failed']),
  startDate: dateParam,
  endDate: dateParam,
};

export const EMAIL_LOG_START: ListState<EmailLogValues> & Required<Pick<ListState<EmailLogValues>, 'sort'>> = {
  search: '',
  values: { ticketNumber: '', status: '', startDate: '', endDate: '' },
  sort: { by: 'sent_at', direction: 'desc' },
  page: 1,
  pageSize: 50,
};

export function toEmailLogFilters({ search, values, sort, page, pageSize }: ListState<EmailLogValues>): EmailLogFilters {
  return {
    page,
    pageSize,
    sortBy: 'sent_at',
    sortDirection: sort?.direction,
    startDate: values.startDate || undefined,
    endDate: values.endDate || undefined,
    status: values.status || undefined,
    recipientEmail: search || undefined,
    ticketNumber: values.ticketNumber || undefined,
  };
}
