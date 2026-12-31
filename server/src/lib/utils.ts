import { type ClassValue, clsx } from 'clsx';
import { uiTwMerge } from '@alga-psa/ui/lib/utils';

export function cn(...inputs: ClassValue[]) {
  return uiTwMerge(clsx(inputs));
}
