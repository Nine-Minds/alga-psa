import type { IContactPhoneNumber, IDocument } from '@alga-psa/types';

export interface ContactTicketPillRow {
  is_closed: boolean;
  status_name: string | null;
  urgency?: string | null;
  itil_urgency?: number | null;
}

export type ContactBentoTranslator = (
  key: string,
  options: { defaultValue: string },
) => string;

export function statusChipClass(isPositive: boolean): string {
  return isPositive
    ? 'border-[rgb(var(--badge-success-border))] bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))]'
    : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] text-[rgb(var(--color-text-600))]';
}

/** A phone's label: its custom type, else its canonical type, else "Other". */
export function phoneType(
  phone: Pick<IContactPhoneNumber, 'custom_type' | 'canonical_type'>,
  t: ContactBentoTranslator,
): string {
  return phone.custom_type || phone.canonical_type || t('contactBento.phoneType.other', { defaultValue: 'Other' });
}

const URGENT_LEVELS = new Set(['critical', 'high', 'urgent']);

export function ticketPill(
  row: ContactTicketPillRow,
  t: ContactBentoTranslator,
): { label: string; className: string } {
  if (row.is_closed) {
    return {
      label: row.status_name || t('contactBento.ticketPill.closed', { defaultValue: 'Closed' }),
      className: 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-500))]',
    };
  }
  if (URGENT_LEVELS.has((row.urgency ?? '').toLowerCase()) || (row.itil_urgency != null && row.itil_urgency <= 2)) {
    return {
      label: t('contactBento.ticketPill.urgent', { defaultValue: 'Urgent' }),
      className: 'border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] text-[rgb(var(--badge-error-text))]',
    };
  }
  if ((row.status_name ?? '').toLowerCase().includes('wait')) {
    return {
      label: row.status_name as string,
      className: 'border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] text-[rgb(var(--badge-warning-text))]',
    };
  }
  return {
    label: row.status_name || t('contactBento.ticketPill.open', { defaultValue: 'Open' }),
    className: 'border border-[rgb(var(--badge-info-border))] bg-[rgb(var(--badge-info-bg))] text-[rgb(var(--badge-info-text))]',
  };
}

export function documentBadge(document: IDocument): string {
  const name = ((document as { file_name?: string }).file_name) || document.document_name || '';
  const dotIndex = name.lastIndexOf('.');
  const ext = dotIndex > 0 ? name.slice(dotIndex + 1) : '';
  if (ext && ext.length <= 4) return ext.toUpperCase();
  const mimeSubtype = ((document as { mime_type?: string }).mime_type)?.split('/')[1];
  if (mimeSubtype) {
    const cleaned = mimeSubtype.replace(/[^a-z0-9]/gi, '').slice(0, 4).toUpperCase();
    if (cleaned) return cleaned;
  }
  return 'DOC';
}
