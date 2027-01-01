import type { QuoteConversionPreview, QuoteConversionPreviewDiscount, QuoteConversionPreviewItem } from '@alga-psa/types';

/** The keys of T a read projection may null or leave out. */
type Hideable<T, K extends keyof T> = Omit<T, K> & { [P in K]?: T[P] | null };

type ProjectedPreviewItem = Hideable<QuoteConversionPreviewItem, 'total_price'>;

/** The conversion preview as served: a money value the user cannot read may be null or absent. */
export type ProjectedConversionPreview =
  Hideable<Omit<QuoteConversionPreview, 'contract_items' | 'invoice_items' | 'sales_order_items' | 'excluded_items' | 'contract_discounts'>, 'contract_monthly_total'>
  & {
    contract_items: ProjectedPreviewItem[];
    invoice_items: ProjectedPreviewItem[];
    sales_order_items: ProjectedPreviewItem[];
    excluded_items: ProjectedPreviewItem[];
    contract_discounts: Array<Hideable<QuoteConversionPreviewDiscount, 'amount' | 'percentage' | 'discount_type'>>;
  };
