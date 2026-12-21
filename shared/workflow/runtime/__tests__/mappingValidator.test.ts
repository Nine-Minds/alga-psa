import { describe, it, expect } from 'vitest';
import {
  validateInputMapping,
  validateInputMappingSchema,
  collectSecretRefs,
  collectSecretRefsFromConfig
} from '../validation/mappingValidator';
import type { InputMapping } from '../types';

describe('mappingValidator', () => {
  describe('validateInputMapping', () => {
    const baseOptions = {
      stepPath: 'root.steps[0]',
      stepId: 'step-1',
      fieldName: 'inputMapping'
    };

    it('returns empty errors for undefined mapping', () => {
      const result = validateInputMapping(undefined, baseOptions);
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
      expect(result.secretRefs.size).toBe(0);
    });

    it('returns empty errors for empty mapping', () => {
      const result = validateInputMapping({}, baseOptions);
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
    });

    it('validates expression syntax', () => {
      const mapping: InputMapping = {
        field1: { $expr: 'payload.name' }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(0);
    });

    it('reports error for empty expression', () => {
      const mapping: InputMapping = {
        field1: { $expr: '' }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].code).toBe('EMPTY_EXPRESSION');
    });

    it('reports error for invalid expression syntax', () => {
      const mapping: InputMapping = {
        field1: { $expr: 'payload..invalid' }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].code).toBe('INVALID_EXPRESSION');
    });

    it('validates secret references', () => {
      const mapping: InputMapping = {
        field1: { $secret: 'API_KEY' }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(0);
      expect(result.secretRefs.has('API_KEY')).toBe(true);
    });

    it('reports error for invalid secret name format', () => {
      const mapping: InputMapping = {
        field1: { $secret: 'invalid secret name!' }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].code).toBe('INVALID_SECRET_NAME');
    });

    it('warns about unknown secrets when knownSecrets provided', () => {
      const mapping: InputMapping = {
        field1: { $secret: 'UNKNOWN_SECRET' }
      };
      const result = validateInputMapping(mapping, {
        ...baseOptions,
        knownSecrets: new Set(['KNOWN_SECRET'])
      });
      expect(result.errors).toHaveLength(0);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].code).toBe('UNKNOWN_SECRET');
    });

    it('does not warn about known secrets', () => {
      const mapping: InputMapping = {
        field1: { $secret: 'KNOWN_SECRET' }
      };
      const result = validateInputMapping(mapping, {
        ...baseOptions,
        knownSecrets: new Set(['KNOWN_SECRET'])
      });
      expect(result.warnings).toHaveLength(0);
    });

    it('validates literal values', () => {
      const mapping: InputMapping = {
        stringField: 'hello',
        numberField: 42,
        boolField: true,
        nullField: null
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(0);
    });

    it('validates nested arrays', () => {
      const mapping: InputMapping = {
        arrayField: [
          { $expr: 'payload.item1' },
          { $secret: 'SECRET1' },
          'literal'
        ]
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(0);
      expect(result.secretRefs.has('SECRET1')).toBe(true);
    });

    it('validates nested objects', () => {
      const mapping: InputMapping = {
        nestedField: {
          inner: { $expr: 'payload.value' },
          secret: { $secret: 'NESTED_SECRET' }
        }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.errors).toHaveLength(0);
      expect(result.secretRefs.has('NESTED_SECRET')).toBe(true);
    });

    it('warns about unknown special keys', () => {
      const mapping: InputMapping = {
        field1: { $unknown: 'value' } as unknown as { $expr: string }
      };
      const result = validateInputMapping(mapping, baseOptions);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].code).toBe('UNKNOWN_SPECIAL_KEY');
    });

    it('reports missing required fields', () => {
      const mapping: InputMapping = {
        optionalField: 'value'
      };
      const result = validateInputMapping(mapping, {
        ...baseOptions,
        requiredFields: ['requiredField1', 'requiredField2']
      });
      expect(result.errors).toHaveLength(2);
      expect(result.errors[0].code).toBe('MISSING_REQUIRED_MAPPING');
      expect(result.errors[1].code).toBe('MISSING_REQUIRED_MAPPING');
    });

    it('does not report present required fields', () => {
      const mapping: InputMapping = {
        requiredField1: 'value1',
        requiredField2: { $expr: 'payload.value' }
      };
      const result = validateInputMapping(mapping, {
        ...baseOptions,
        requiredFields: ['requiredField1', 'requiredField2']
      });
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('validateInputMappingSchema', () => {
    const baseOptions = {
      stepPath: 'root.steps[0]',
      stepId: 'step-1',
      fieldName: 'inputMapping'
    };

    const schema = {
      type: 'object',
      required: ['foo'],
      properties: {
        foo: {
          type: 'object',
          required: ['bar'],
          properties: {
            bar: { type: 'string' }
          }
        }
      }
    };

    it('reports missing top-level required field', () => {
      const result = validateInputMappingSchema({}, schema, baseOptions);
      expect(result).toHaveLength(1);
      expect(result[0].code).toBe('MISSING_REQUIRED_MAPPING');
    });

    it('reports missing nested required field when parent is object literal', () => {
      const result = validateInputMappingSchema({ foo: {} }, schema, baseOptions);
      expect(result).toHaveLength(1);
      expect(result[0].message).toContain('inputMapping.foo.bar');
    });

    it('does not report nested required when parent is mapped via expression', () => {
      const result = validateInputMappingSchema({ foo: { $expr: 'payload.foo' } }, schema, baseOptions);
      expect(result).toHaveLength(0);
    });

    it('passes when required fields are fully mapped', () => {
      const result = validateInputMappingSchema({ foo: { bar: { $expr: 'payload.bar' } } }, schema, baseOptions);
      expect(result).toHaveLength(0);
    });

    /**
     * The designer's "+ Set" fills a newly set input with a placeholder — an
     * empty text box, or the 0 a cleared number box writes — for the author to
     * type over. Left in place it used to publish fine and then fail the run
     * with Zod's own wording and no field name ("Too small: expected string to
     * have >=1 characters"), which is how a condition set-and-left-empty on
     * assets.find killed a scheduled run.
     */
    describe('placeholder literals left in a published mapping', () => {
      const conditionsSchema = {
        type: 'object',
        properties: {
          conditions: {
            type: 'object',
            properties: {
              antivirus_status: { type: 'string', minLength: 1, maxLength: 50 },
              pending_patches_at_least: { type: 'integer', minimum: 1, maximum: 100000 },
              agent_status: { type: 'string', enum: ['online', 'offline', 'overdue', 'unknown'] },
              has_failed_patches: { type: 'boolean' }
            }
          },
          asset_type: { type: 'string', minLength: 1 },
          note: { type: 'string' }
        }
      };

      it('reports a nested text condition that is set but empty', () => {
        const result = validateInputMappingSchema({ conditions: { antivirus_status: '' } }, conditionsSchema, baseOptions);

        expect(result).toHaveLength(1);
        expect(result[0].code).toBe('EMPTY_LITERAL_VALUE');
        expect(result[0].message).toContain('inputMapping.conditions.antivirus_status');
        expect(result[0].message).toContain('set but empty');
      });

      it('reports a top-level text input that is set but empty', () => {
        const result = validateInputMappingSchema({ asset_type: '   ' }, conditionsSchema, baseOptions);

        expect(result).toHaveLength(1);
        expect(result[0].message).toContain('inputMapping.asset_type');
      });

      it('reports a choice left unchosen', () => {
        const result = validateInputMappingSchema({ conditions: { agent_status: '' } }, conditionsSchema, baseOptions);

        expect(result).toHaveLength(1);
        expect(result[0].code).toBe('EMPTY_LITERAL_VALUE');
      });

      it('reports a yes/no left blank, which the action would refuse on every run', () => {
        const result = validateInputMappingSchema({ conditions: { has_failed_patches: '' } }, conditionsSchema, baseOptions);

        expect(result).toHaveLength(1);
        expect(result[0].code).toBe('EMPTY_LITERAL_VALUE');
        expect(result[0].message).toContain('inputMapping.conditions.has_failed_patches');
      });

      it('reports a yes/no or number saved as text', () => {
        const result = validateInputMappingSchema(
          { conditions: { has_failed_patches: 'false', pending_patches_at_least: '5' } },
          conditionsSchema,
          baseOptions
        );

        expect(result.map((error) => error.code)).toEqual(['LITERAL_TYPE_MISMATCH', 'LITERAL_TYPE_MISMATCH']);
        const messages = result.map((error) => error.message).join('\n');
        expect(messages).toContain('has_failed_patches" is the text "false", but this input takes yes or no');
        expect(messages).toContain('pending_patches_at_least" is the text "5", but this input takes a number');
      });

      it('reports a number cleared below its allowed range, naming the range', () => {
        const result = validateInputMappingSchema(
          { conditions: { pending_patches_at_least: 0 } },
          conditionsSchema,
          baseOptions
        );

        expect(result).toHaveLength(1);
        expect(result[0].code).toBe('LITERAL_OUT_OF_RANGE');
        expect(result[0].message).toContain('at least 1');
      });

      it('accepts everything the field schema itself accepts', () => {
        const result = validateInputMappingSchema(
          {
            conditions: {
              antivirus_status: 'at_risk',
              pending_patches_at_least: 10,
              agent_status: 'online',
              has_failed_patches: true
            },
            asset_type: 'workstation',
            // No minLength on this one, so a deliberate blank stays legal.
            note: ''
          },
          conditionsSchema,
          baseOptions
        );

        expect(result).toEqual([]);
      });

      it('leaves expressions and secrets to run time', () => {
        const result = validateInputMappingSchema(
          { conditions: { antivirus_status: { $expr: 'payload.status' } }, asset_type: { $secret: 'TYPE' } },
          conditionsSchema,
          baseOptions
        );

        expect(result).toEqual([]);
      });
    });
  });

  describe('collectSecretRefs', () => {
    it('returns empty set for undefined mapping', () => {
      const refs = collectSecretRefs(undefined);
      expect(refs.size).toBe(0);
    });

    it('collects secret refs from simple mapping', () => {
      const mapping: InputMapping = {
        field1: { $secret: 'SECRET1' },
        field2: { $secret: 'SECRET2' },
        field3: { $expr: 'payload.value' }
      };
      const refs = collectSecretRefs(mapping);
      expect(refs.size).toBe(2);
      expect(refs.has('SECRET1')).toBe(true);
      expect(refs.has('SECRET2')).toBe(true);
    });

    it('collects secret refs from nested structures', () => {
      const mapping: InputMapping = {
        nested: {
          deep: { $secret: 'DEEP_SECRET' }
        },
        array: [
          { $secret: 'ARRAY_SECRET' }
        ]
      };
      const refs = collectSecretRefs(mapping);
      expect(refs.size).toBe(2);
      expect(refs.has('DEEP_SECRET')).toBe(true);
      expect(refs.has('ARRAY_SECRET')).toBe(true);
    });
  });

  describe('collectSecretRefsFromConfig', () => {
    it('returns empty set for undefined config', () => {
      const refs = collectSecretRefsFromConfig(undefined);
      expect(refs.size).toBe(0);
    });

    it('collects secret refs from config object', () => {
      const config = {
        inputMapping: {
          field1: { $secret: 'SECRET1' }
        },
        other: {
          nested: { $secret: 'SECRET2' }
        }
      };
      const refs = collectSecretRefsFromConfig(config);
      expect(refs.size).toBe(2);
      expect(refs.has('SECRET1')).toBe(true);
      expect(refs.has('SECRET2')).toBe(true);
    });

    it('handles arrays in config', () => {
      const config = {
        items: [
          { $secret: 'SECRET1' },
          { value: { $secret: 'SECRET2' } }
        ]
      };
      const refs = collectSecretRefsFromConfig(config);
      expect(refs.size).toBe(2);
    });
  });
});
