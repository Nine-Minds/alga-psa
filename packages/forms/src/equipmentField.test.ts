/**
 * Equipment field in the shared form schema (S41 / F065): normalization, validation of the
 * schema itself, and how an answer is read back.
 */
import { describe, expect, it } from 'vitest';
import {
  describeFormAnswer,
  normalizeBasicFormSchema,
  readEquipmentNames,
  validateBasicFormSchema,
  EQUIPMENT_NAMES_PAYLOAD_KEY,
} from './formSchema';
import { collectFormFieldIssues } from './formValidation';

const ASSET_ID = '5d7f4d3e-3c1b-4a8e-9a53-2f6a7d9b1c01';
const schema = {
  fields: [
    { key: 'laptop', type: 'equipment', label: ' Laptop ', required: true, placeholder: ' Pick one ' },
  ],
};

describe('equipment field normalization', () => {
  it('keeps the type, label, placeholder and required flag', () => {
    const [field] = normalizeBasicFormSchema(schema).fields;
    expect(field).toMatchObject({
      key: 'laptop',
      type: 'equipment',
      label: 'Laptop',
      required: true,
      placeholder: 'Pick one',
    });
  });

  it('is a valid schema element', () => {
    expect(validateBasicFormSchema(schema)).toEqual({ isValid: true, errors: [] });
  });
});

describe('equipment field validation', () => {
  const fields = normalizeBasicFormSchema(schema).fields;

  it('requires an answer', () => {
    expect(collectFormFieldIssues({ fields, values: {} })).toMatchObject([
      { fieldKey: 'laptop', issue: { rule: 'required' } },
    ]);
  });

  it('rejects an answer that is not an item reference', () => {
    expect(collectFormFieldIssues({ fields, values: { laptop: 'a stolen laptop' } })).toMatchObject([
      { fieldKey: 'laptop', issue: { rule: 'type' } },
    ]);
    expect(collectFormFieldIssues({ fields, values: { laptop: `asset:${ASSET_ID}` } })).toEqual([]);
  });
});

describe('equipment answer display', () => {
  const [field] = normalizeBasicFormSchema(schema).fields;
  const ref = `asset:${ASSET_ID}`;

  it('shows the recorded item name', () => {
    const itemNames = readEquipmentNames({ [EQUIPMENT_NAMES_PAYLOAD_KEY]: { [ref]: 'Latitude 5440 (LT-7)' } });
    expect(describeFormAnswer(field, ref, { itemNames })).toBe('Latitude 5440 (LT-7)');
  });

  it('never shows the reference when no name was recorded', () => {
    expect(describeFormAnswer(field, ref)).toBe('');
    expect(readEquipmentNames({})).toEqual({});
    expect(readEquipmentNames({ [EQUIPMENT_NAMES_PAYLOAD_KEY]: [1, 2] })).toEqual({});
  });
});
