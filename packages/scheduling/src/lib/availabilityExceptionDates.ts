import { toPlainDate } from '@alga-psa/core';
import { z } from 'zod';

export const MAX_AVAILABILITY_EXCEPTION_DAYS = 366;
export const exceptionDateSchema = z.iso.date().refine((date) => !date.startsWith('0000-'));

export function getExceptionDateRange(startDate: string, endDate: string) {
  if (!exceptionDateSchema.safeParse(startDate).success || !exceptionDateSchema.safeParse(endDate).success) {
    return null;
  }

  const start = toPlainDate(startDate);
  const days = start.until(toPlainDate(endDate)).days + 1;
  return days >= 1 && days <= MAX_AVAILABILITY_EXCEPTION_DAYS ? { start, days } : null;
}
