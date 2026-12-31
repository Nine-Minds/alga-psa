import { isClientUserType } from '@alga-psa/types';
import type {
  AuthorizationEvaluationInput,
  BuiltinAuthorizationProvider,
  BuiltinAuthorizationResult,
  FieldRedactionResult,
  MutationGuardResult,
  RelationshipRule,
} from '../contracts';
import { evaluateRelationshipRules } from '../relationships';
import { ALLOW_ALL_SCOPE, DENY_ALL_SCOPE, intersectAuthorizationScopes } from '../scope';
import { evaluateBuiltinRuleResolvers } from './builtinResolverEvaluation';
import { builtinClosedFields } from '../builtinRuleResolvers';
import { resolveVisibleContactIds } from '../../portal/visibility';
import { admitMutation } from '../mutationAdmission';

export type BuiltinRelationshipRulesResolver = (
  input: AuthorizationEvaluationInput
) => RelationshipRule[];

/**
 * Default subject-aware built-in relationship rules. Client-portal subjects are
 * scoped to their own client (fail-closed `same_client`); internal subjects
 * retain today's allow-all built-in behavior so RBAC/bundle narrowing keep
 * working unchanged. This is the global default when no explicit
 * `relationshipRules` or `resolveRelationshipRules` option is supplied.
 */
export function resolveDefaultBuiltinRelationshipRules(
  input: AuthorizationEvaluationInput
): RelationshipRule[] {
  if (isClientUserType(input.subject.userType)) {
    return [{ template: 'same_client' }];
  }
  return [];
}

export interface BuiltinProviderConfig {
  relationshipRules?: RelationshipRule[];
  resolveRelationshipRules?: BuiltinRelationshipRulesResolver;
  mutationGuards?: Array<(input: AuthorizationEvaluationInput) => MutationGuardResult | Promise<MutationGuardResult>>;
  fieldRedactionResolver?: (input: AuthorizationEvaluationInput) => string[] | Promise<string[]>;
}

export class BuiltinAuthorizationKernelProvider implements BuiltinAuthorizationProvider {
  private readonly relationshipRules: RelationshipRule[] | null;
  private readonly resolveRelationshipRules: BuiltinRelationshipRulesResolver | null;
  private readonly mutationGuards: Array<
    (input: AuthorizationEvaluationInput) => MutationGuardResult | Promise<MutationGuardResult>
  >;
  private readonly fieldRedactionResolver?: (input: AuthorizationEvaluationInput) => string[] | Promise<string[]>;

  constructor(config: BuiltinProviderConfig = {}) {
    this.relationshipRules = config.relationshipRules ?? null;
    this.resolveRelationshipRules = config.resolveRelationshipRules ?? null;
    this.mutationGuards = config.mutationGuards ?? [];
    this.fieldRedactionResolver = config.fieldRedactionResolver;
  }

  private resolveRules(input: AuthorizationEvaluationInput): RelationshipRule[] {
    if (this.resolveRelationshipRules) {
      return this.resolveRelationshipRules(input);
    }
    if (this.relationshipRules !== null) {
      return this.relationshipRules;
    }
    return resolveDefaultBuiltinRelationshipRules(input);
  }

  private sameClientRuleActive(rules: RelationshipRule[]): boolean {
    return rules.some((rule) => rule.template === 'same_client');
  }

  /**
   * Registered built-in rule resolvers (see builtinRuleResolvers.ts) are intersected with whatever this provider
   * resolves for the subject: the default, static `relationshipRules`, or a caller-supplied
   * `resolveRelationshipRules`. Composing here, after the base evaluation, makes them take effect in every
   * kernel that builds this provider, and means they can only narrow. With none applying the base result is
   * returned untouched.
   */
  async evaluate(input: AuthorizationEvaluationInput): Promise<BuiltinAuthorizationResult> {
    const base = await this.evaluateBaseRules(input);
    const resolver = evaluateBuiltinRuleResolvers(input);
    if (!resolver) return base;
    return {
      allowed: base.allowed && resolver.allowed,
      scope: intersectAuthorizationScopes(base.scope, resolver.scope),
      reasons: [...base.reasons, ...resolver.reasons],
    };
  }

  private async evaluateBaseRules(input: AuthorizationEvaluationInput): Promise<BuiltinAuthorizationResult> {
    const rules = this.resolveRules(input);

    if (!input.record) {
      if (rules.some((rule) => rule.template === 'contact_visibility')) {
        const visibility = input.contactVisibility;
        if (!visibility?.clientId || visibility.visibleBoardIds?.length === 0 ||
            (visibility.effectiveTicketScope !== 'client' &&
              (visibility.effectiveTicketScope !== 'contact' || !visibility.contactId))) {
          return { allowed: false, scope: DENY_ALL_SCOPE, reasons: [] };
        }
        // A constraint list is a pure conjunction and cannot express the OR the
        // `contact_visibility` template evaluates (own/reports ∨ profile grant ∨
        // watcher ∨ contact group). Emit the strictly *narrower* conjunct instead: the contact
        // and the people who report to them. Fails closed. Consumers that need
        // the full predicate use the template's compileSql/matches.
        const visibleContactIds = resolveVisibleContactIds(visibility);
        return {
          allowed: true,
          scope: {
            allowAll: false,
            denied: false,
            constraints: [
              { field: 'client_id', operator: 'eq', value: visibility.clientId },
              ...(visibility.visibleBoardIds === null ? [] : [
                { field: 'board_id', operator: 'in' as const, value: visibility.visibleBoardIds },
              ]),
              ...(visibility.effectiveTicketScope === 'contact' ? [
                visibleContactIds.length === 1
                  ? { field: 'contact_name_id', operator: 'eq' as const, value: visibility.contactId }
                  : { field: 'contact_name_id', operator: 'in' as const, value: visibleContactIds },
              ] : []),
            ],
          },
          reasons: [],
        };
      }
      // Scope-only evaluation. A client subject with the same_client rule must
      // never produce an unconstrained allow: constrain to the subject's client
      // when known, deny when it is missing.
      if (this.sameClientRuleActive(rules) && isClientUserType(input.subject.userType)) {
        if (input.subject.clientId) {
          return {
            allowed: true,
            scope: {
              allowAll: false,
              denied: false,
              constraints: [{ field: 'client_id', operator: 'eq', value: input.subject.clientId }],
            },
            reasons: [
              {
                stage: 'builtin',
                sourceType: 'builtin',
                code: 'builtin_client_scope',
                message: 'Client subject scoped to its own client records.',
                metadata: { clientId: input.subject.clientId },
              },
            ],
          };
        }

        return {
          allowed: false,
          scope: DENY_ALL_SCOPE,
          reasons: [
            {
              stage: 'builtin',
              sourceType: 'builtin',
              code: 'builtin_client_scope_missing',
              message: 'Client subject has no resolvable client scope; denying.',
            },
          ],
        };
      }

      return {
        allowed: true,
        scope: ALLOW_ALL_SCOPE,
        reasons: [
          {
            stage: 'builtin',
            sourceType: 'builtin',
            code: 'builtin_no_record_scope',
            message: 'No record context was provided; builtin rules did not further narrow scope.',
          },
        ],
      };
    }

    const relationshipResult = evaluateRelationshipRules(rules, input);

    if (!relationshipResult.allowed) {
      return {
        allowed: false,
        scope: DENY_ALL_SCOPE,
        reasons: relationshipResult.reasons,
      };
    }

    return {
      allowed: true,
      scope: relationshipResult.scope,
      reasons: relationshipResult.reasons,
    };
  }

  async authorizeMutation(input: AuthorizationEvaluationInput): Promise<MutationGuardResult> {
    // The one principal-level write gate (a lapsed seat technician); throws its own refusal.
    await admitMutation(input);
    for (const guard of this.mutationGuards) {
      const result = await guard(input);
      if (!result.allowed) {
        return result;
      }
    }

    return {
      allowed: true,
      reasons: [
        {
          stage: 'mutation',
          sourceType: 'builtin',
          code: 'mutation_guards_passed',
          message: 'Built-in mutation guards passed.',
        },
      ],
    };
  }

  async resolveFieldRedactions(input: AuthorizationEvaluationInput): Promise<FieldRedactionResult> {
    const fields = [...new Set([...((await this.fieldRedactionResolver?.(input)) ?? []), ...builtinClosedFields(input)])];

    return {
      fields,
      reasons:
        fields.length > 0
          ? [
              {
                stage: 'redaction',
                sourceType: 'builtin',
                code: 'builtin_redaction_applied',
                message: 'Built-in field redaction rules were applied.',
                metadata: { fields },
              },
            ]
          : [],
    };
  }
}
