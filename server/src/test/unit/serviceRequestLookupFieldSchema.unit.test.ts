import { describe, expect, it } from 'vitest';
import {
  normalizeBasicFormSchema,
  resolveStaticDefaultValues,
  validateBasicFormSchema,
} from '../../lib/service-requests/basicFormBuilder';
import { isUnsupportedFieldType } from '@alga-psa/ui/form-fields';
import { renderServiceRequestTemplate } from '../../lib/service-requests/ticketTextTemplate';
import { buildTicketDescription, buildTicketTitle } from '../../lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';
import { getSubmissionFieldDisplay } from '../../app/client-portal/request-services/submissionFieldPresentation';
import { validateSubmissionAgainstPublishedSchema } from '../../lib/service-requests/submissionService';

const lookup = (extra: Record<string, unknown> = {}) => ({
  key: 'manager',
  type: 'lookup',
  label: 'Manager',
  lookup: { entity: 'contact', scope: 'requester-client' },
  ...extra,
});

describe('unknown field types', () => {
  it('normalizer preserves an unknown type instead of coercing it to short-text', () => {
    const { fields } = normalizeBasicFormSchema({ fields: [{ key: 'a', type: 'hologram', label: 'Rating' }] });
    expect(fields[0].type).toBe('hologram');
  });

  it('validation rejects it with the field label and position (the check is no longer dead)', () => {
    const result = validateBasicFormSchema({ fields: [{ key: 'a', type: 'hologram', label: 'Rating' }] });
    expect(result.isValid).toBe(false);
    expect(result.errors.join('\n')).toContain('Field #1 ("Rating") has unsupported type "hologram"');
  });

  it('a missing type is the legacy plain-text field, not an unknown type', () => {
    for (const type of [undefined, null, '']) {
      const raw = type === undefined ? { key: 'a', label: 'A' } : { key: 'a', label: 'A', type };
      expect(validateBasicFormSchema({ fields: [raw] }).isValid).toBe(true);
      expect(normalizeBasicFormSchema({ fields: [raw] }).fields[0].type).toBe('short-text');
      expect(isUnsupportedFieldType(type)).toBe(false);
    }
  });

  it('re-saving a draft does not rewrite an unknown type', () => {
    const once = normalizeBasicFormSchema({ fields: [{ key: 'a', type: 'hologram', label: 'Rating' }] });
    expect(normalizeBasicFormSchema(once).fields[0].type).toBe('hologram');
  });

  it('the registry says which types are unsupported; a missing type is not one', () => {
    expect(isUnsupportedFieldType('hologram')).toBe(true);
    expect(isUnsupportedFieldType('lookup')).toBe(false);
    // Types added beside the lookup are real types, never read as unsupported rows.
    expect(isUnsupportedFieldType('rating')).toBe(false);
    expect(isUnsupportedFieldType('equipment')).toBe(false);
    expect(isUnsupportedFieldType(undefined)).toBe(false);
  });

  it('static defaults skip an unknown type rather than treating it as text', () => {
    expect(
      resolveStaticDefaultValues({ fields: [{ key: 'a', type: 'hologram', label: 'A', defaultValue: 'x' }] })
    ).toEqual({});
  });
});

describe('lookup field schema validation', () => {
  it('accepts a contact lookup and defaults scope from the entity', () => {
    expect(validateBasicFormSchema({ fields: [lookup()] }).isValid).toBe(true);
    const { fields } = normalizeBasicFormSchema({
      fields: [{ key: 'm', type: 'lookup', label: 'M', lookup: { entity: 'contact' } }],
    });
    expect(fields[0].lookup).toEqual({ entity: 'contact', scope: 'requester-client' });
  });

  it('requires an entity', () => {
    for (const bad of [{ lookup: undefined }, { lookup: {} }, { lookup: { scope: 'tenant' } }]) {
      const result = validateBasicFormSchema({ fields: [lookup(bad)] });
      expect(result.errors.join('\n')).toContain('requires an entity');
    }
  });

  it('rejects an unknown entity', () => {
    const result = validateBasicFormSchema({ fields: [lookup({ lookup: { entity: 'asset' } })] });
    expect(result.errors.join('\n')).toContain('unsupported lookup entity "asset"');
  });

  it('refuses static options and a default value', () => {
    const withOptions = validateBasicFormSchema({
      fields: [lookup({ options: [{ label: 'A', value: 'a' }] })],
    });
    expect(withOptions.errors.join('\n')).toContain('cannot have static options');
    const withDefault = validateBasicFormSchema({ fields: [lookup({ defaultValue: 'abc' })] });
    expect(withDefault.errors.join('\n')).toContain('cannot have a default value');
  });

  it('never allows contacts to be scoped to the whole tenant', () => {
    const result = validateBasicFormSchema({ fields: [lookup({ lookup: { entity: 'contact', scope: 'tenant' } })] });
    expect(result.errors.join('\n')).toContain('cannot use scope "tenant"');
  });

  it('filters must be allowlisted scalars', () => {
    expect(
      validateBasicFormSchema({ fields: [lookup({ lookup: { entity: 'contact', filters: { role: 'Manager' } } })] }).isValid
    ).toBe(true);
    const bad = validateBasicFormSchema({
      fields: [lookup({ lookup: { entity: 'contact', filters: { role: { $ne: 1 }, password: 'x' } } })],
    });
    expect(bad.errors.join('\n')).toContain('"role" must be a string or boolean');
    expect(bad.errors.join('\n')).toContain('"password" is not supported');
  });
});

describe('lookup answers render as labels, never ids', () => {
  const schema = { fields: [lookup()] };
  const format = { locale: 'en', yes: 'Yes', no: 'No' };
  const id = '3f7c0000-0000-4000-8000-000000000001';

  it('template placeholder uses the label snapshot, and never the id when the entity is gone', () => {
    expect(
      renderServiceRequestTemplate('{{manager}}', {
        formSchema: schema,
        payload: { manager: id },
        format: { ...format, referenceLabels: { manager: 'Jane Doe' } },
      })
    ).toBe('Jane Doe');
    const unresolved = renderServiceRequestTemplate('{{manager}}', {
      formSchema: schema,
      payload: { manager: id },
      format,
    });
    expect(unresolved).not.toContain(id);
  });

  it('ticket description row uses the label', () => {
    const description = buildTicketDescription(
      { formSchema: schema, payload: { manager: id }, format: { ...format, referenceLabels: { manager: 'Jane Doe' } } },
      {}
    );
    expect(description).toContain('Jane Doe');
    expect(description).not.toContain(id);
  });

  it('a lookup id is never the ticket subject fallback', () => {
    const title = buildTicketTitle(
      { formSchema: schema, payload: { manager: id }, format: { ...format, referenceLabels: { manager: 'Jane Doe' } } },
      'abcdef12-0000-4000-8000-000000000000',
      {}
    );
    expect(title).not.toContain(id);
  });

  it('submission detail shows the label, or a placeholder when it no longer resolves', () => {
    const field = schema.fields[0];
    const show = (referenceLabels: Record<string, string>) =>
      getSubmissionFieldDisplay(field, schema.fields, { manager: id }, [], {
        ...format,
        referenceLabels,
        unresolved: '(gone)',
      });
    expect(show({ manager: 'Jane Doe' })).toEqual({ kind: 'text', text: 'Jane Doe' });
    expect(show({})).toEqual({ kind: 'text', text: '(gone)' });
  });
});

describe('submission required check vs unsupported published types', () => {
  const formSchema = {
    fields: [
      { key: 'summary', type: 'short-text', label: 'Summary', required: true },
      { key: 'satisfaction', type: 'hologram', label: 'Satisfaction score', required: true },
      { key: 'untyped', label: 'Untyped', required: true },
    ],
  };

  it('does not require a question the portal cannot render, but still requires the others', () => {
    const errors = validateSubmissionAgainstPublishedSchema({ formSchema, payload: {} });
    expect(errors).toEqual(['Required field missing: "Summary"', 'Required field missing: "Untyped"']);
  });

  it('the portal and the server read a missing type the same way: an answerable text question', () => {
    // What the portal renders (it draws from the normalised schema)...
    const portalFields = normalizeBasicFormSchema(formSchema).fields;
    const untyped = portalFields.find((field) => field.key === 'untyped')!;
    expect(untyped.type).toBe('short-text');
    expect(isUnsupportedFieldType(untyped.type)).toBe(false);
    expect(untyped.required).toBe(true);
    // ...is what the server accepts: the answered untyped question satisfies the required check.
    expect(
      validateSubmissionAgainstPublishedSchema({
        formSchema,
        payload: { summary: 'New laptop', untyped: 'typed into the text box' },
      })
    ).toEqual([]);
    for (const type of [null, '']) {
      const schema = { fields: [{ key: 'untyped', label: 'Untyped', required: true, type }] };
      expect(normalizeBasicFormSchema(schema).fields[0].type).toBe('short-text');
      expect(validateSubmissionAgainstPublishedSchema({ formSchema: schema, payload: {} })).toEqual([
        'Required field missing: "Untyped"',
      ]);
      expect(
        validateSubmissionAgainstPublishedSchema({ formSchema: schema, payload: { untyped: 'x' } })
      ).toEqual([]);
    }
  });
});
