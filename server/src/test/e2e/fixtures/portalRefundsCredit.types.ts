export interface SeededInvoice {
  invoiceId: string;
  number: string;
}

export interface SeededDocument {
  documentId: string;
  fileId: string;
  body: string;
}

export interface SeedResult {
  clientId: string;
  profiles: { head: string; branch: string };
  restricted: { userId: string; email: string };
  full: { userId: string; email: string };
  invoices: Record<
    'split' | 'restored' | 'used' | 'repayment' | 'failed' | 'pending' | 'cashOnly' | 'branchCredit' | 'branchSource' | 'open',
    SeededInvoice
  > & { split: SeededInvoice & { paymentId: string } };
  documents: { head: SeededDocument; branch: SeededDocument };
}
