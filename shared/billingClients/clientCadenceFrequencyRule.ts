import type { BillingCycleType } from '@alga-psa/types';

/**
 * The one place that knows what a billing frequency means under CLIENT cadence.
 *
 * A client-cadence line derives its service periods from the client's billing
 * cycle, never from `contract_lines.billing_frequency` (the engine reads that
 * column only for contract cadence and prepaid blocks). So a "quarterly" line on
 * a monthly client billed its full rate every month while reports normalized it
 * to a third of that. The rate is per CLIENT billing period, full stop.
 *
 * Authoring therefore stops offering a frequency the engine will ignore: under
 * client cadence a line stores the client's cycle, and an explicitly divergent
 * frequency is a typed refusal (`ClientCadenceFrequencyNotAllowedError`) that
 * names the client's cycle and the way out (bill on the contract's own cadence).
 *
 * Legacy rows are never rewritten here: the refusal fires only on a REQUESTED
 * change (a frequency or cadence-owner value that differs from what is stored),
 * so renaming or re-rating an existing mismatched line still saves and keeps its
 * stored frequency. {@link contractCadenceFrequencyAudit} surfaces those rows so
 * an MSP can resolve each one explicitly.
 */

export const CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE = 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED';

/**
 * Frequencies contract-anniversary cadence can actually schedule. Mirrors
 * `SUPPORTED_CONTRACT_CADENCE_FREQUENCIES` in recurringAuthoringValidation.ts,
 * which re-exports this list so there is exactly one definition.
 */
export const SUPPORTED_CONTRACT_CADENCE_FREQUENCIES = [
  'monthly',
  'quarterly',
  'semi-annually',
  'annually',
] as const;

export type SupportedContractCadenceFrequency = (typeof SUPPORTED_CONTRACT_CADENCE_FREQUENCIES)[number];

const SUPPORTED_CONTRACT_CADENCE_FREQUENCY_SET = new Set<string>(SUPPORTED_CONTRACT_CADENCE_FREQUENCIES);

/**
 * Live spellings of one cadence. `contract_lines.billing_frequency` is free
 * text and the product bills several spellings of the same word: the
 * contract-cadence materializer schedules `annual` and `semiannually` next to
 * `annually` and `semi-annually` (contractCadenceServicePeriodMaterialization
 * `normalizeCadenceFrequency`, and the same list in contractCadenceCoverageAudit),
 * and `bi_weekly` is read as `bi-weekly` by `canonicalRecurringFrequency`.
 * Folding them here is what keeps this rule agreeing with the engine: without
 * it an `annual` contract-cadence line the engine does bill looked unsupported,
 * and an `annual` line on an `annually` client looked like a mismatch.
 *
 * Covers every spelling the repo's other cadence vocabulary folds
 * (`packages/billing/src/lib/cadenceVocabulary.ts` `CANONICAL_CADENCE`, which the
 * materializer and the quote cadence bands read), `semi-annual` included:
 * omitting one produced a self-contradictory refusal that named *semi-annually*
 * as a supported alternative to the `semi-annual` the user had just typed, and a
 * mismatch chip on a `semi-annually` client. `cadenceVocabularyAgreement.test.ts`
 * pins the two tables together.
 */
export const CADENCE_SPELLING_ALIASES: Readonly<Record<string, string>> = {
  annual: 'annually',
  semiannually: 'semi-annually',
  semi_annually: 'semi-annually',
  'semi-annual': 'semi-annually',
  bi_weekly: 'bi-weekly',
};

/**
 * Canonical cadence spelling shared by `clients.billing_cycle` and
 * `contract_lines.billing_frequency`. The alias spellings above fold into the
 * canonical one; anything unknown is returned trimmed and lower-cased so two
 * unknown spellings of the same word still compare equal.
 */
export function canonicalCadenceName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  return CADENCE_SPELLING_ALIASES[normalized] ?? normalized;
}

/** Every cycle a client or a billing profile can bill on. */
export const BILLING_CYCLES: readonly BillingCycleType[] = [
  'weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually',
];

/** The cycle a billing profile sets, or null to inherit. Unknown legacy text inherits. */
export function profileBillingCycle(value: string | null | undefined): BillingCycleType | null {
  const canonical = canonicalCadenceName(value);
  return BILLING_CYCLES.find((cycle) => cycle === canonical) ?? null;
}

/**
 * {@link canonicalCadenceName} as SQL, for the queries that must fold a cadence
 * spelling in the database: the mismatch audit (so it returns the mismatching
 * rows instead of every client-cadence line in the tenant) and the contract
 * revenue reports (so they value a line at the cadence the engine bills it on).
 *
 * Generated from the one alias table rather than hand-written per query,
 * because a spelling folded in JS but not here is silently wrong in a way no
 * caller can correct: the audit counts a mismatch its own list then drops, and
 * `contracts.revenue` valued an `annual` line — which the engine does bill once
 * a year — as a monthly one, 12x the MRR the dashboard shows for the same row.
 *
 * `expression` may be a column or a larger SQL expression; it is interpolated
 * twice, so pass only trusted SQL. Matched whole-value rather than by `replace`,
 * which would rewrite 'annually' into 'annuallyly'.
 */
export const canonicalCadenceSql = (expression: string): string => {
  const normalized = `lower(trim(${expression}))`;
  const whens = Object.entries(CADENCE_SPELLING_ALIASES)
    .map(([alias, canonical]) => `when '${alias}' then '${canonical}'`)
    .join(' ');
  return `(case ${normalized} ${whens} else ${normalized} end)`;
};

/**
 * The cycle a client-cadence line bills on, for a query that has joined the
 * client and its billing profiles: `buildLineInvoiceProfileResolver`'s rule in
 * SQL. Each argument is a table alias of `client_billing_profiles`; `clientCycle`
 * is a column. A profile's unknown legacy text inherits, as in
 * `profileBillingCycle`. Pass only trusted SQL.
 */
export const lineBillingCycleSql = (aliases: {
  lineProfile: string;
  contractProfile: string;
  defaultProfile: string;
  clientCycle: string;
}): string => {
  const { lineProfile, contractProfile, defaultProfile, clientCycle } = aliases;
  const cycleOf = (profile: string) => {
    const cycle = canonicalCadenceSql(`${profile}.billing_cycle`);
    return `(CASE WHEN ${cycle} IN (${BILLING_CYCLES.map((name) => `'${name}'`).join(', ')}) THEN ${cycle} END)`;
  };
  return `COALESCE(CASE
    WHEN ${lineProfile}.billing_profile_id IS NOT NULL
      AND NOT (${lineProfile}.is_active AND ${lineProfile}.bills_separately) THEN ${cycleOf(defaultProfile)}
    WHEN ${lineProfile}.billing_profile_id IS NOT NULL THEN ${cycleOf(lineProfile)}
    WHEN ${contractProfile}.is_active AND ${contractProfile}.bills_separately THEN ${cycleOf(contractProfile)}
    ELSE ${cycleOf(defaultProfile)} END, ${clientCycle})`;
};

/** True when a line frequency and a client billing cycle name the same cadence. */
export function cadenceNamesMatch(
  billingFrequency: string | null | undefined,
  clientBillingCycle: string | null | undefined,
): boolean {
  const frequency = canonicalCadenceName(billingFrequency);
  const cycle = canonicalCadenceName(clientBillingCycle);
  return frequency !== null && cycle !== null && frequency === cycle;
}

export function isSupportedContractCadenceFrequency(value: string | null | undefined): boolean {
  const canonical = canonicalCadenceName(value);
  return canonical !== null && SUPPORTED_CONTRACT_CADENCE_FREQUENCY_SET.has(canonical);
}

/**
 * The cadence a line is actually billed on, for any READER that shows or
 * simulates a frequency.
 *
 * Under client cadence the engine derives the line's service periods from
 * `clients.billing_cycle` and never reads `contract_lines.billing_frequency`,
 * so the stored frequency is not what gets charged. A reader that prints the
 * stored value next to the rate tells the customer the wrong period; one that
 * steps a ledger by it simulates invoices nobody will receive.
 *
 * A billing profile can set its own cycle for the lines it invoices: pass that
 * one (`loadLineCycleOverrides`) in place of the client's where it applies.
 */
export function effectiveBillingCadence(
  line: { cadence_owner?: string | null; billing_frequency?: string | null },
  clientBillingCycle: string | null | undefined,
): string | null {
  const cycle = canonicalCadenceName(clientBillingCycle);
  if ((line.cadence_owner ?? 'client') === 'client' && cycle !== null) return cycle;
  return canonicalCadenceName(line.billing_frequency);
}

/**
 * What a CONTRACT bills on, for the header stat and the contract list.
 *
 * `contracts.billing_frequency` is not that: the engine schedules per line, so a
 * contract whose only line is a quarterly contract-cadence line bills quarterly
 * however the header row was stored (quick add records the client's cycle there
 * because it authors client-cadence lines by default). Readers therefore derive
 * the cadence from the lines' EFFECTIVE schedules — the client's cycle for
 * client-cadence lines, the line's own frequency for contract-cadence ones — and
 * say so only when the lines agree.
 */
export type EffectiveContractCadence =
  /** Every line bills on the same cadence. */
  | { status: 'single'; cadence: string; fromClientCycle: boolean }
  /** Lines bill on more than one cadence; no single frequency describes the contract. */
  | { status: 'mixed' }
  /** Nothing to derive from (no lines, or client-cadence lines with no known cycle). */
  | { status: 'unknown' };

export function resolveEffectiveContractCadence(input: {
  /** `billing_frequency` of each line billing on the contract's own schedule. */
  contractCadenceFrequencies: readonly (string | null | undefined)[];
  /** Whether any line follows the client's billing schedule. */
  hasClientCadenceLines: boolean;
  clientBillingCycle: string | null | undefined;
}): EffectiveContractCadence {
  const clientCycle = canonicalCadenceName(input.clientBillingCycle);
  // Client-cadence lines bill on a cycle we cannot name here, so no cadence
  // derived from the rest of the lines describes the whole contract.
  if (input.hasClientCadenceLines && clientCycle === null) {
    return { status: 'unknown' };
  }

  const cadences = new Set<string>();
  for (const frequency of input.contractCadenceFrequencies) {
    const canonical = canonicalCadenceName(frequency);
    if (canonical !== null) cadences.add(canonical);
  }
  if (input.hasClientCadenceLines && clientCycle !== null) {
    cadences.add(clientCycle);
  }

  if (cadences.size === 0) return { status: 'unknown' };
  if (cadences.size > 1) return { status: 'mixed' };
  const [cadence] = [...cadences];
  return {
    status: 'single',
    cadence,
    fromClientCycle: input.hasClientCadenceLines && cadence === clientCycle,
  };
}

const formatEnglishList = (values: readonly string[]): string => {
  if (values.length <= 1) return values[0] ?? '';
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(', ')}, and ${values[values.length - 1]}`;
};

const supportedFrequenciesInEnglish = (): string =>
  formatEnglishList(
    SUPPORTED_CONTRACT_CADENCE_FREQUENCIES.map((frequency) => (frequency === 'annually' ? 'annual' : frequency)),
  );

// Both sentences name the frequency with a definite article rather than "a",
// because the word substituted in is a cadence name — and the translated
// surfaces interpolate a localized label ("Annually", "Halbjährlich"), where no
// indefinite article fits every value. "the annually frequency" reads the same
// in every locale's copy of the sentence.
export function clientCadenceFrequencyNotAllowedMessage(
  authoredFrequency: string,
  clientBillingCycle: string,
): string {
  return (
    `This line invoices on the client billing schedule (${clientBillingCycle}), so its rate is charged once per ` +
    `${clientBillingCycle} period and the ${authoredFrequency} frequency would be ignored. ` +
    `Either price the line per ${clientBillingCycle} period, or switch it to the contract's own schedule to bill ${authoredFrequency}.`
  );
}

export function unsupportedContractCadenceFrequencyMessage(
  authoredFrequency: string,
  clientBillingCycle: string,
): string {
  return (
    `The ${authoredFrequency} frequency cannot be billed here: the client's billing schedule is ${clientBillingCycle}, ` +
    `and the contract's own schedule supports ${supportedFrequenciesInEnglish()} billing frequencies only. ` +
    `Price the line per ${clientBillingCycle} period, or change the client's billing schedule.`
  );
}

/**
 * Typed refusal for an explicitly requested frequency the client cadence cannot
 * honour. Carries the client's cycle and the authored frequency so every
 * surface (server action, REST 400, dialog) can say the same thing.
 */
export class ClientCadenceFrequencyNotAllowedError extends Error {
  readonly code = CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE;
  readonly statusCode = 400;
  readonly authoredFrequency: string;
  readonly clientBillingCycle: string;
  /** False when contract cadence cannot schedule the authored frequency either. */
  readonly contractCadenceSupported: boolean;
  /**
   * True when this is a COPY (preset / template / custom line) that the user can
   * resolve by picking one of the two options, rather than a direct authoring
   * mistake. Callers surface it as a choice instead of a plain refusal.
   */
  readonly choiceRequired: boolean;
  readonly authoredRate: number | null;
  readonly quoteItemName?: string;

  constructor(input: {
    authoredFrequency: string;
    clientBillingCycle: string;
    message?: string;
    choiceRequired?: boolean;
    authoredRate?: number | null;
    quoteItemName?: string;
  }) {
    const contractCadenceSupported = isSupportedContractCadenceFrequency(input.authoredFrequency);
    super(
      input.message
      ?? (contractCadenceSupported
        ? clientCadenceFrequencyNotAllowedMessage(input.authoredFrequency, input.clientBillingCycle)
        : unsupportedContractCadenceFrequencyMessage(input.authoredFrequency, input.clientBillingCycle)),
    );
    this.quoteItemName = input.quoteItemName;
    if (input.quoteItemName) this.message = `${input.quoteItemName}: ${this.message}`;
    this.authoredRate = input.authoredRate ?? null;
    this.name = 'ClientCadenceFrequencyNotAllowedError';
    this.authoredFrequency = input.authoredFrequency;
    this.clientBillingCycle = input.clientBillingCycle;
    this.contractCadenceSupported = contractCadenceSupported;
    this.choiceRequired = Boolean(input.choiceRequired) && contractCadenceSupported;
  }

  /** Structured payload the REST error envelope carries alongside the message. */
  get details(): {
    authoredFrequency: string;
    authoredRate: number | null;
    quoteItemName?: string;
    clientBillingCycle: string;
    contractCadenceSupported: boolean;
    choiceRequired: boolean;
    resolutions: readonly DivergentFrequencyResolution[];
  } {
    return {
      ...(this.quoteItemName ? { quoteItemName: this.quoteItemName } : {}),
      authoredFrequency: this.authoredFrequency,
      authoredRate: this.authoredRate,
      clientBillingCycle: this.clientBillingCycle,
      contractCadenceSupported: this.contractCadenceSupported,
      choiceRequired: this.choiceRequired,
      resolutions: this.contractCadenceSupported
        ? (['contract-cadence', 'client-period'] as const)
        : (['client-period'] as const),
    };
  }
}

/**
 * Cross-bundle safe check: error classes can be duplicated across module graphs
 * (server actions vs. packages), so also accept the code marker.
 */
export function isClientCadenceFrequencyNotAllowedError(
  error: unknown,
): error is ClientCadenceFrequencyNotAllowedError {
  return (
    error instanceof ClientCadenceFrequencyNotAllowedError
    || (
      typeof error === 'object'
      && error !== null
      && (error as { code?: unknown }).code === CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED_CODE
    )
  );
}

/**
 * The i18n key and interpolation for this refusal.
 *
 * Lives beside the error rather than in a package helper because every package
 * that surfaces it must name the same translated sentence, and `@alga-psa/
 * clients` may not depend on `@alga-psa/billing` (where the `actionError`
 * wrapper lives). The refusal has two shapes: contract cadence can schedule the
 * authored frequency (the user picks), or it cannot — each key says the right
 * thing, and both carry the cycle and frequency so every locale names them.
 */
export function clientCadenceFrequencyErrorTranslation(
  error: Pick<
    ClientCadenceFrequencyNotAllowedError,
    'authoredFrequency' | 'clientBillingCycle' | 'contractCadenceSupported' | 'quoteItemName'
  >,
): { key: string; params: Record<string, string | { messageKey: string; defaultValue: string }> } {
  const label = (value: string) => ({
    messageKey: `features/billing:enums.billingFrequency.${canonicalCadenceName(value)}`,
    defaultValue: value,
  });
  return {
    key: error.quoteItemName ? 'msp/contract-lines:errors.line.quoteCadenceFrequencyUnsupported' : error.contractCadenceSupported
      ? 'msp/contract-lines:errors.line.clientCadenceFrequencyNotAllowed'
      : 'msp/contract-lines:errors.line.clientCadenceFrequencyUnsupported',
    params: { frequency: label(error.authoredFrequency), cycle: label(error.clientBillingCycle),
      ...(error.quoteItemName ? { item: error.quoteItemName } : {}),
    },
  };
}

export type ClientCadenceFrequencyIntent =
  /** The authored frequency already is the client's cycle (or no frequency was authored). */
  | { status: 'ok-client-cycle'; billingFrequency: string }
  /**
   * The authored frequency diverges and contract cadence CAN schedule it: the
   * user picks between the contract's own schedule at the authored frequency and
   * the authored rate per client period.
   */
  | {
      status: 'choice-required';
      authoredFrequency: string;
      clientCycle: string;
      contractCadenceSupported: true;
      message: string;
    }
  /** The authored frequency diverges and contract cadence cannot schedule it either. */
  | {
      status: 'unsupported';
      authoredFrequency: string;
      clientCycle: string;
      contractCadenceSupported: false;
      message: string;
    };

/**
 * What a client-cadence line authored at `authoredFrequency` should do on a
 * client billing `clientCycle`. Shared by template/preset copies, the custom
 * line dialog, quick-add, the add-lines dialog and the REST from-template path
 * so all of them offer the same two choices (or the same refusal).
 */
export function resolveClientCadenceFrequencyIntent(input: {
  authoredFrequency: string | null | undefined;
  clientCycle: string | null | undefined;
}): ClientCadenceFrequencyIntent {
  const clientCycle = canonicalCadenceName(input.clientCycle);
  const authoredFrequency = canonicalCadenceName(input.authoredFrequency);

  // No client cycle to compare against (a template has no client): nothing to
  // decide here; the destination contract's client resolves it at save time.
  if (clientCycle === null) {
    return { status: 'ok-client-cycle', billingFrequency: authoredFrequency ?? 'monthly' };
  }
  if (authoredFrequency === null || authoredFrequency === clientCycle) {
    return { status: 'ok-client-cycle', billingFrequency: clientCycle };
  }
  if (!isSupportedContractCadenceFrequency(authoredFrequency)) {
    return {
      status: 'unsupported',
      authoredFrequency,
      clientCycle,
      contractCadenceSupported: false,
      message: unsupportedContractCadenceFrequencyMessage(authoredFrequency, clientCycle),
    };
  }
  return {
    status: 'choice-required',
    authoredFrequency,
    clientCycle,
    contractCadenceSupported: true,
    message: clientCadenceFrequencyNotAllowedMessage(authoredFrequency, clientCycle),
  };
}

/**
 * What a COPY of a preset / template line onto a client still needs the user
 * for, decided WITHOUT writing anything.
 *
 * The dialogs copy each selected source in its own transaction, so a refusal
 * first discovered inside {@link resolveCopiedClientCadenceFrequency} would
 * leave the sources before it committed. This mirrors that function's refusals
 * for both cadence owners so a preflighted batch never reaches one:
 *
 * - a client-cadence source whose frequency diverges from the cycle is the
 *   `choice-required` / `unsupported` pair {@link resolveClientCadenceFrequencyIntent}
 *   already describes;
 * - a CONTRACT-cadence source keeps its authored frequency, so the only thing
 *   that can stop it is a frequency the contract schedule cannot materialize
 *   (weekly, bi-weekly) — including one that happens to equal the client's
 *   cycle, which is why this cannot be answered by comparing the two.
 */
export function resolveCopiedRecurringLineIntent(input: {
  sourceCadenceOwner: string | null | undefined;
  sourceBillingFrequency: string | null | undefined;
  clientBillingCycle: string | null | undefined;
}): ClientCadenceFrequencyIntent {
  if (input.sourceCadenceOwner === 'contract') {
    const clientCycle = canonicalCadenceName(input.clientBillingCycle);
    const authored = canonicalCadenceName(input.sourceBillingFrequency);
    if (clientCycle === null || authored === null || isSupportedContractCadenceFrequency(authored)) {
      return { status: 'ok-client-cycle', billingFrequency: authored ?? 'monthly' };
    }
    return {
      status: 'unsupported',
      authoredFrequency: authored,
      clientCycle,
      contractCadenceSupported: false,
      message: unsupportedContractCadenceFrequencyMessage(authored, clientCycle),
    };
  }
  return resolveClientCadenceFrequencyIntent({
    authoredFrequency: input.sourceBillingFrequency,
    clientCycle: input.clientBillingCycle,
  });
}

/** How a divergent copy was resolved by the user. */
export type DivergentFrequencyResolution = 'contract-cadence' | 'client-period';

/**
 * Which schedule a copy will actually bill on, for a SCREEN that describes the
 * selection before it is saved. `undecided` is a divergent source whose choice
 * has not been made (or cannot be made at all), so no schedule can be named yet.
 */
export type CopiedRecurringLineCadenceOwner = 'client' | 'contract' | 'undecided';

/**
 * The cadence owner {@link resolveCopiedClientCadenceFrequency} will store for a
 * copy, without throwing.
 *
 * The write path answers this question by refusing a divergent copy that has no
 * resolution; a dialog has to describe the same selection while that choice is
 * still open, so it asks here instead. An explicit `contract-cadence` resolution
 * is honoured exactly as the write path honours it — including on a source whose
 * frequency already equals the client's cycle.
 */
export function resolveCopiedRecurringLineCadenceOwner(input: {
  sourceCadenceOwner: string | null | undefined;
  sourceBillingFrequency: string | null | undefined;
  clientBillingCycle: string | null | undefined;
  resolution?: DivergentFrequencyResolution | null;
}): CopiedRecurringLineCadenceOwner {
  const intent = resolveCopiedRecurringLineIntent(input);
  // Nothing can bill this copy as it stands; the screen shows the refusal.
  if (intent.status === 'unsupported') return 'undecided';
  if (intent.status === 'choice-required') {
    if (!input.resolution) return 'undecided';
    return input.resolution === 'contract-cadence' ? 'contract' : 'client';
  }
  if (input.sourceCadenceOwner === 'contract') return 'contract';
  return input.resolution === 'contract-cadence'
    && isSupportedContractCadenceFrequency(intent.billingFrequency)
    ? 'contract'
    : 'client';
}

export type CopiedRecurringLineCadence = {
  cadence_owner: 'client' | 'contract';
  /** Null only when the source carried no frequency and there is no client cycle. */
  billing_frequency: string | null;
  intent: ClientCadenceFrequencyIntent;
};

/**
 * The cadence a preset / template / custom line copy takes on a given client.
 *
 * The SOURCE line's own cadence owner is decisive: a line stored
 * `cadence_owner='contract'` copies through with its authored frequency
 * untouched (contract cadence honours it; the supported-frequency rule in
 * recurringAuthoringValidation still applies) and never enters this flow. Only
 * lines resolving to client cadence do.
 *
 * A divergent client-cadence copy is never silently normalized and never a bare
 * error: without an explicit `resolution` it throws a typed
 * `ClientCadenceFrequencyNotAllowedError` with `choiceRequired`, carrying the
 * authored frequency, the client's cycle and whether contract cadence can
 * schedule it, so the caller can offer the two options.
 */
export function resolveCopiedClientCadenceFrequency(input: {
  sourceCadenceOwner: string | null | undefined;
  sourceBillingFrequency: string | null | undefined;
  authoredRate?: number | null;
  clientBillingCycle: string | null | undefined;
  resolution?: DivergentFrequencyResolution | null;
}): CopiedRecurringLineCadence {
  const sourceOwner = input.sourceCadenceOwner === 'contract' ? 'contract' : 'client';
  const authored = canonicalCadenceName(input.sourceBillingFrequency);

  if (sourceOwner === 'contract') {
    // Contract cadence honours the authored frequency — but only the ones its
    // schedule can materialize. A weekly (or bi-weekly) source copied here
    // generates no service periods at all, so the live line would never
    // invoice; the copy is refused instead of creating it. With no destination
    // cycle (a template cloned into another template) there is no client
    // schedule to name, and the template's own authoring validation applies.
    const destinationCycle = canonicalCadenceName(input.clientBillingCycle);
    if (destinationCycle !== null && authored !== null && !isSupportedContractCadenceFrequency(authored)) {
      throw new ClientCadenceFrequencyNotAllowedError({
        authoredFrequency: authored,
        authoredRate: input.authoredRate,
        clientBillingCycle: destinationCycle,
      });
    }
    return {
      cadence_owner: 'contract',
      billing_frequency: authored,
      intent: { status: 'ok-client-cycle', billingFrequency: authored ?? 'monthly' },
    };
  }

  const intent = resolveClientCadenceFrequencyIntent({
    authoredFrequency: input.sourceBillingFrequency,
    clientCycle: input.clientBillingCycle,
  });

  if (intent.status === 'ok-client-cycle') {
    // A matching destination cycle does not cancel an explicit choice of
    // contract cadence. Only supported contract frequencies may take it.
    if (input.resolution === 'contract-cadence') {
      if (!isSupportedContractCadenceFrequency(intent.billingFrequency)) {
        throw new ClientCadenceFrequencyNotAllowedError({
          authoredFrequency: intent.billingFrequency,
          authoredRate: input.authoredRate,
          clientBillingCycle: canonicalCadenceName(input.clientBillingCycle) ?? intent.billingFrequency,
        });
      }
      return { cadence_owner: 'contract', billing_frequency: intent.billingFrequency, intent };
    }
    return { cadence_owner: 'client', billing_frequency: intent.billingFrequency, intent };
  }
  if (intent.status === 'unsupported') {
    throw new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: intent.authoredFrequency,
      authoredRate: input.authoredRate,
      clientBillingCycle: intent.clientCycle,
      message: intent.message,
    });
  }
  if (!input.resolution) {
    throw new ClientCadenceFrequencyNotAllowedError({
      authoredFrequency: intent.authoredFrequency,
      authoredRate: input.authoredRate,
      clientBillingCycle: intent.clientCycle,
      message: intent.message,
      choiceRequired: true,
    });
  }
  return input.resolution === 'contract-cadence'
    ? { cadence_owner: 'contract', billing_frequency: intent.authoredFrequency, intent }
    : { cadence_owner: 'client', billing_frequency: intent.clientCycle, intent };
}
