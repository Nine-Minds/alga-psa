/** A provider comparison is scoped to one operation and all its completed steps. */
export interface AdjustmentAccountingBinding {
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  organisationId: string;
  operationId: string;
  sourceEffectId: string;
}

export type AdjustmentAccountingStep = 'correction' | 'cash_note_refund' | 'credit_application' | 'credit_restoration';

export interface AdjustmentAccountingStepIdentity {
  step: AdjustmentAccountingStep;
  reference: string;
  effectId: string;
}

export interface AdjustmentAccountingRemoteRecord extends AdjustmentAccountingStepIdentity {
  binding: AdjustmentAccountingBinding;
  remoteId: string;
  entityType: 'Invoice' | 'CreditMemo' | 'Payment' | 'RefundReceipt' | 'JournalEntry';
  /** Current provider revision, or a deterministic version fingerprint. */
  version: string;
}

export interface AdjustmentAccountingStepRequest extends AdjustmentAccountingStepIdentity {
  binding: AdjustmentAccountingBinding;
  /** Immutable confirmed operation payload, including original components and cash evidence. */
  source: Readonly<Record<string, unknown>>;
  prerequisiteIds: Readonly<Record<string, string>>;
  amountMinor?: number;
}

export type AdjustmentAccountingLookup =
  | { kind: 'found'; record: AdjustmentAccountingRemoteRecord }
  | ({ kind: 'absent'; binding: AdjustmentAccountingBinding } & AdjustmentAccountingStepIdentity)
  | { kind: 'ambiguous' | 'conflict' | 'unavailable' };

/** All amounts are integer minor units. Cash is a signed delta. Reductions are positive. */
export interface AdjustmentAccountingEconomics {
  currency: string;
  sourceInvoiceMinor: number;
  sourcePaymentMinor: number;
  effectMinor: number;
  cashMovementMinor: number;
  taxReductionMinor: number;
  revenueReductionMinor: number;
  remainingCreditMinor: number;
  /** Keyed by mapped remote invoice ID, for the source and every affected invoice. */
  openReceivablesMinor: Record<string, number>;
}

export interface AdjustmentAccountingObservation {
  binding: AdjustmentAccountingBinding;
  records: AdjustmentAccountingRemoteRecord[];
  sourceIds: Readonly<Record<string, string>>;
  economics: AdjustmentAccountingEconomics;
}

export interface AdjustmentAccountingCreditApplicationEvidence extends AdjustmentAccountingStepIdentity {
  binding: AdjustmentAccountingBinding;
  creditNoteId: string;
  invoiceId: string;
  currency: string;
  amountMinor: number;
  availableCreditMinor: number;
  invoiceOpenMinor: number;
  creditNoteVersion: string;
  invoiceVersion: string;
  /** Whether the note, receivable, existing allocations and provider policy permit this exact application. */
  compatible: boolean;
}

export interface AdjustmentAccountingProvider {
  /** Opt into the second cash step only when the destination requires a note followed by a refund. */
  cashNoteRefund: boolean;
  /** A repayment is closed by hand only when its evidence shows no difference at all. */
  readonly exactRepaymentEvidence?: boolean;
  /**
   * One step name can cover several operations (cash, spendable credit and
   * repayment are all corrections). Pass the request to decide per operation.
   */
  supportsStep(step: AdjustmentAccountingStep, request?: AdjustmentAccountingStepRequest): boolean;
  /**
   * Optional check made before a write when the record is absent. Return a
   * stable reason when this destination cannot perform this particular request
   * (capability, permission or mapping): the step is blocked and nothing is
   * written. A check that throws blocks the step the same way.
   */
  writeRefusal?(request: AdjustmentAccountingStepRequest): Promise<string | undefined>;
  lookup(request: AdjustmentAccountingStepRequest): Promise<AdjustmentAccountingLookup>;
  /**
   * Read current credit, invoice and allocation evidence from the bound
   * destination. Return undefined when applicable evidence cannot be verified.
   */
  inspectCreditApplication?(request: AdjustmentAccountingStepRequest): Promise<AdjustmentAccountingCreditApplicationEvidence | undefined>;
  /**
   * Accounting-only write. The provider must atomically prevent duplicate economic
   * effects for the binding and stable step reference, even across overlapping
   * requests after a worker loses its lease. An eventually consistent negative
   * lookup or an accepted in-flight write is insufficient to return 'absent'.
   * For credit applications, condition the write on the supplied evidence
   * still holding in the provider, including current allocations and versions.
   * Refuse the write if those conditions cannot be enforced.
   */
  write(request: AdjustmentAccountingStepRequest, creditEvidence?: AdjustmentAccountingCreditApplicationEvidence): Promise<void>;
  /**
   * Read current records and economics from the destination. Preserve missing,
   * voided, conflicting and incompatible records as an unavailable observation.
   * Requests can include just the completed steps during recovery. Verify each
   * requested step's amount and prerequisite relationships, including the note
   * and target invoice for an application, before returning its record.
   * Return sourceIds only after verifying the source customer, invoice and payment
   * links. In manual mode, independently prove the reference binds to the given
   * effect. A manually created record may be returned for a previously unmapped
   * step if its provenance is verifiable against the request.
   */
  observe(request: {
    binding: AdjustmentAccountingBinding;
    source: Readonly<Record<string, unknown>>;
    records: readonly AdjustmentAccountingRemoteRecord[];
    steps: readonly AdjustmentAccountingStepRequest[];
    sourceIds: Readonly<Record<string, string>>;
    invoiceIds: readonly string[];
    manualReference?: string;
  }): Promise<AdjustmentAccountingObservation | undefined>;
}
