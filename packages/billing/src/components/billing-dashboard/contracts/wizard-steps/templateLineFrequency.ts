import {
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
  resolveClientCadenceFrequencyIntent,
  type ClientCadenceFrequencyIntent,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import type {
  ClientTemplateLineEditInput,
  ClientTemplateLinesView,
} from '@alga-psa/billing/actions/contractWizardActions';

type TemplateLine = ClientTemplateLinesView['lines'][number];

/** An intent that still needs the user: a choice to make, or a refusal to read. */
export type UnresolvedClientCadenceIntent = Extract<
  ClientCadenceFrequencyIntent,
  { status: 'choice-required' } | { status: 'unsupported' }
>;

/**
 * What a template line's authored frequency means on the destination client.
 *
 * A line stored `cadence_owner='contract'` bills on the contract's own schedule
 * and its frequency IS honoured, so it never enters this flow. A client-cadence
 * line bills once per client period whatever it says, so a frequency that is not
 * the client's cycle has to be answered before the contract is created.
 */
export function templateLineClientCadenceIntent(
  line: Pick<TemplateLine, 'cadence_owner' | 'billing_frequency'>,
  clientBillingCycle: string | null | undefined,
  edit?: Pick<ClientTemplateLineEditInput, 'billing_frequency'>,
): ClientCadenceFrequencyIntent | null {
  if ((line.cadence_owner ?? 'client') !== 'client') return null;
  if (!clientBillingCycle) return null;
  return resolveClientCadenceFrequencyIntent({
    authoredFrequency: edit?.billing_frequency ?? line.billing_frequency,
    clientCycle: clientBillingCycle,
  });
}

/**
 * The frequency a template line billing on the CONTRACT's own schedule would be
 * copied with, when that schedule cannot materialize it — otherwise null.
 *
 * Contract cadence honours the line's frequency, but only the ones it can
 * schedule (monthly, quarterly, semi-annually, annually). A weekly line creates
 * no service periods, so the copy would be a live line that never invoices; the
 * step offers only supported frequencies and this blocks a stored one before the
 * clone runs (the server copy refuses the same combination).
 */
export function unsupportedContractCadenceTemplateFrequency(
  line: Pick<TemplateLine, 'cadence_owner' | 'billing_frequency'>,
  edit?: Pick<ClientTemplateLineEditInput, 'billing_frequency'>,
): string | null {
  if ((line.cadence_owner ?? 'client') !== 'contract') return null;
  const frequency = canonicalCadenceName(edit?.billing_frequency ?? line.billing_frequency);
  if (frequency === null || isSupportedContractCadenceFrequency(frequency)) return null;
  return frequency;
}

/**
 * Template lines whose authored frequency the client's schedule will not bill,
 * paired with the intent that says what the user can do about it.
 */
export function divergentTemplateLineIntents(
  view: Pick<ClientTemplateLinesView, 'lines' | 'client_billing_cycle'> | null | undefined,
  edits: ClientTemplateLineEditInput[],
): Array<{ line: TemplateLine; intent: UnresolvedClientCadenceIntent }> {
  if (!view) return [];
  const results: Array<{ line: TemplateLine; intent: UnresolvedClientCadenceIntent }> = [];
  for (const line of view.lines) {
    const intent = templateLineClientCadenceIntent(
      line,
      view.client_billing_cycle,
      edits.find((edit) => edit.template_line_id === line.template_line_id),
    );
    if (intent && intent.status !== 'ok-client-cycle') {
      results.push({ line, intent });
    }
  }
  return results;
}

/** Why a template line cannot be cloned as it stands. */
export type TemplateLineFrequencyBlocker =
  /** It bills on the client's schedule at a frequency that schedule ignores. */
  | { kind: 'client-cadence'; lineName: string; intent: UnresolvedClientCadenceIntent }
  /** It bills on the contract's own schedule at a frequency that cannot be scheduled. */
  | { kind: 'contract-cadence-unsupported'; lineName: string; billingFrequency: string };

/**
 * The template line blocking Finish because its divergent frequency is
 * unanswered (or unanswerable), or null when every line is settled. Asked
 * BEFORE the first write: the server clone refuses the same copy, and that
 * refusal would roll the whole contract back after the header was built.
 *
 * Returns the INTENT rather than a sentence; the wizard renders it with
 * `useClientCadenceFrequencyIntentMessage` so the blocking text is in the
 * reader's language (`intent.message` is English by construction, built in
 * `shared/` for REST bodies and action errors).
 */
export function divergentTemplateLineBlocker(
  view: Pick<ClientTemplateLinesView, 'lines' | 'client_billing_cycle'> | null | undefined,
  edits: ClientTemplateLineEditInput[],
): TemplateLineFrequencyBlocker | null {
  for (const { line, intent } of divergentTemplateLineIntents(view, edits)) {
    const edit = edits.find((candidate) => candidate.template_line_id === line.template_line_id);
    if (intent.status === 'unsupported' || !edit?.divergent_frequency_resolution) {
      return { kind: 'client-cadence', lineName: line.line_name, intent };
    }
  }
  for (const line of view?.lines ?? []) {
    const billingFrequency = unsupportedContractCadenceTemplateFrequency(
      line,
      edits.find((edit) => edit.template_line_id === line.template_line_id),
    );
    if (billingFrequency !== null) {
      return { kind: 'contract-cadence-unsupported', lineName: line.line_name, billingFrequency };
    }
  }
  return null;
}

/** The destination a recorded frequency approval was given for. */
export type TemplateFrequencyApprovalDestination = {
  clientId: string | null;
  clientBillingCycle: string | null;
};

/**
 * Whether approvals recorded for `previous` still answer `next`.
 *
 * An approval is consent for ONE destination: "bill 900.00 every month" answers
 * a monthly client, and carrying that answer to a weekly client would store
 * weekly billing nobody agreed to. A change of client — or of that client's
 * cycle — therefore drops every recorded answer, the way the preset dialogs do.
 *
 * A destination that was merely not KNOWN yet is not a change: a resumed draft
 * carries the answers it was saved with, and its client's cycle arrives a render
 * after the client id does.
 */
export function templateFrequencyApprovalsStillApply(
  previous: TemplateFrequencyApprovalDestination,
  next: TemplateFrequencyApprovalDestination,
): boolean {
  if (previous.clientId !== null && next.clientId !== null && previous.clientId !== next.clientId) {
    return false;
  }
  const previousCycle = canonicalCadenceName(previous.clientBillingCycle);
  const nextCycle = canonicalCadenceName(next.clientBillingCycle);
  return previousCycle === null || nextCycle === null || previousCycle === nextCycle;
}

/**
 * The same edits with every recorded frequency approval dropped, or the given
 * array when none was recorded (so state is left alone).
 */
export function templateLineEditsWithoutFrequencyApprovals(
  edits: ClientTemplateLineEditInput[],
): ClientTemplateLineEditInput[] {
  if (!edits.some((edit) => edit.divergent_frequency_resolution)) return edits;
  return edits.map(({ divergent_frequency_resolution: _dropped, ...rest }) => rest);
}
