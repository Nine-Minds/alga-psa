import {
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
): { lineName: string; intent: UnresolvedClientCadenceIntent } | null {
  for (const { line, intent } of divergentTemplateLineIntents(view, edits)) {
    const edit = edits.find((candidate) => candidate.template_line_id === line.template_line_id);
    if (intent.status === 'unsupported' || !edit?.divergent_frequency_resolution) {
      return { lineName: line.line_name, intent };
    }
  }
  return null;
}
