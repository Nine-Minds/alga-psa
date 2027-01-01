/**
 * Shared Tag Model - Core business logic for tag operations
 * This model contains the essential tag business logic extracted from
 * server actions and used by both server actions and workflow actions.
 */

import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import {
  TaggedEntityType,
  TagDefinition,
  TagMapping,
  CreateTagInput,
  CreateTagOutput
} from '../interfaces/tag.interfaces';
import { ValidationResult } from '../interfaces/validation.interfaces';

// =============================================================================
// VALIDATION SCHEMAS
// =============================================================================

// Core tag validation schema
export const tagFormSchema = z.object({
  tag_text: z.string().min(1, 'Tag text is required').max(50, 'Tag text too long (max 50 characters)'),
  tagged_id: z.string().guid('Tagged ID must be a valid UUID'),
  tagged_type: z.enum(['client', 'contact', 'project_task', 'document', 'knowledge_base_article', 'opportunity']),
  board_id: z.string().guid().optional().nullable(),
  background_color: z.string().regex(/^#[0-9A-F]{6}$/i).optional().nullable(),
  text_color: z.string().regex(/^#[0-9A-F]{6}$/i).optional().nullable()
});

// Tag definition schema
export const tagDefinitionSchema = z.object({
  tag_id: z.string().guid(),
  tenant: z.string().guid(),
  tag_text: z.string(),
  tagged_type: z.enum(['client', 'contact', 'project_task', 'document', 'knowledge_base_article', 'opportunity']),
  board_id: z.string().guid().nullable(),
  background_color: z.string().nullable(),
  text_color: z.string().nullable(),
  created_at: z.string()
});

// Tag mapping schema
export const tagMappingSchema = z.object({
  mapping_id: z.string().guid(),
  tenant: z.string().guid(),
  tag_id: z.string().guid(),
  tagged_id: z.string().guid(),
  tagged_type: z.enum(['client', 'contact', 'project_task', 'document', 'knowledge_base_article', 'opportunity']),
  created_by: z.string().guid().nullable(),
  created_at: z.string()
});

// =============================================================================
// Re-export interfaces for backward compatibility
// =============================================================================

export type {
  TaggedEntityType,
  TagDefinition,
  TagMapping,
  CreateTagInput,
  CreateTagOutput
} from '../interfaces/tag.interfaces';
export type { ValidationResult } from '../interfaces/validation.interfaces';

// =============================================================================
// COLOR GENERATION
// =============================================================================

/**
 * Generate colors for a tag based on its text
 * Extracted from server/src/utils/colorUtils.ts logic
 */
export function generateTagColors(text: string): { background: string; text: string } {
  // Simple hash function to generate consistent colors
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = text.charCodeAt(i) + ((hash << 5) - hash);
  }

  // Generate background color
  const hue = Math.abs(hash) % 360;
  const saturation = 70; // Fixed saturation for consistency
  const lightness = 85; // Light background

  const background = `hsl(${hue}, ${saturation}%, ${lightness}%)`;

  // Convert to hex for storage
  const backgroundHex = hslToHex(hue, saturation, lightness);

  // Text color should be dark for light backgrounds
  const textHex = '#2C3E50'; // Dark gray for readability

  return {
    background: backgroundHex,
    text: textHex
  };
}

/**
 * Convert HSL to Hex color
 */
function hslToHex(h: number, s: number, l: number): string {
  l /= 100;
  const a = s * Math.min(l, 1 - l) / 100;
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}

// =============================================================================
// VALIDATION HELPER FUNCTIONS
// =============================================================================

/**
 * Validates form data using the provided schema
 */
export function validateData<T>(schema: z.ZodSchema<T>, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const errorMessages = error.issues.map(err => `${err.path.join('.')}: ${err.message}`).join(', ');
      throw new Error(`Validation failed: ${errorMessages}`);
    }
    throw error;
  }
}

/**
 * Validate tag text format
 */
export function validateTagText(tagText: string): ValidationResult {
  if (!tagText || !tagText.trim()) {
    return { valid: false, errors: ['Tag text is required'] };
  }

  const trimmedText = tagText.trim();

  if (trimmedText.length > 50) {
    return { valid: false, errors: ['Tag text too long (max 50 characters)'] };
  }

  // Allow letters, numbers, spaces, and common punctuation
  if (!/^[a-zA-Z0-9\-_\s!@#$%^&*()+=\[\]{};':",./<>?]+$/.test(trimmedText)) {
    return { valid: false, errors: ['Tag text contains invalid characters'] };
  }

  return { valid: true, data: trimmedText };
}

// =============================================================================
// CORE TAG MODEL
// =============================================================================

export class UnknownTagDefinitionError extends Error {
  constructor(taggedType: TagDefinition['tagged_type']) {
    super(`Invalid ${taggedType} tag definition ID`);
  }
}

export class TagModel {
  /**
   * Validates tag creation input
   */
  static validateCreateTagInput(input: CreateTagInput): ValidationResult {
    try {
      // Validate tag text
      const textValidation = validateTagText(input.tag_text);
      if (!textValidation.valid) {
        return textValidation;
      }

      // Validate with schema
      const validatedData = validateData(tagFormSchema, {
        ...input,
        tag_text: textValidation.data
      });

      return { valid: true, data: validatedData };
    } catch (error) {
      return {
        valid: false,
        errors: [error instanceof Error ? error.message : 'Validation failed']
      };
    }
  }

  /**
   * Get or create tag definition
   */
  /** Definitions a caller is selecting now: an id that is not a definition of this type is an error. */
  static async getDefinitionsByIds(
    trx: Knex.Transaction,
    tenant: string,
    taggedType: TagDefinition['tagged_type'],
    ids: readonly string[],
    lock = false,
  ): Promise<TagDefinition[]> {
    const definitions = await TagModel.findDefinitionsByIds(trx, tenant, taggedType, ids, lock);
    if (definitions.length !== new Set(ids.map((id) => id.toLowerCase())).size) {
      throw new UnknownTagDefinitionError(taggedType);
    }
    return definitions;
  }

  /**
   * Definitions that saved configuration refers to. "Delete all" removes a definition even while
   * configuration refers to it, so ids whose definition is gone are skipped.
   */
  static async findDefinitionsByIds(
    trx: Knex.Transaction,
    tenant: string,
    taggedType: TagDefinition['tagged_type'],
    ids: readonly string[],
    lock = false,
  ): Promise<TagDefinition[]> {
    const unique = [...new Set(ids.map((id) => z.string().guid().parse(id).toLowerCase()))];
    if (!unique.length) return [];
    const query = tenantDb(trx, tenant).table<TagDefinition>('tag_definitions')
      .where({ tagged_type: taggedType })
      .whereIn('tag_id', unique)
      .orderBy('tag_id');
    const rows = await (lock ? query.forUpdate() : query);
    const byId = new Map(rows.map((row) => [row.tag_id, row]));
    return unique.flatMap((id) => byId.get(id) ?? []);
  }

  static async getOrCreateTagDefinition(
    tagText: string,
    taggedType: TagDefinition['tagged_type'],
    tenant: string,
    trx: Knex.Transaction,
    options?: {
      board_id?: string;
      created_by?: string | null;
      background_color?: string | null;
      text_color?: string | null;
    }
  ): Promise<TagDefinition> {
    const db = tenantDb(trx, tenant);
    // Check if definition already exists
    const existing = await db.table<TagDefinition>('tag_definitions')
      .where({
        tag_text: tagText,
        tagged_type: taggedType,
      })
      .first();

    if (existing) {
      return existing;
    }

    // Generate colors if not provided
    let backgroundColor = options?.background_color;
    let textColor = options?.text_color;

    if (!backgroundColor || !textColor) {
      const colors = generateTagColors(tagText);
      backgroundColor = backgroundColor || colors.background;
      textColor = textColor || colors.text;
    }

    // Create new definition
    const tagId = uuidv4();
    const now = new Date().toISOString();

    const definition: TagDefinition = {
      tag_id: tagId,
      tenant,
      tag_text: tagText,
      tagged_type: taggedType,
      board_id: options?.board_id || null,
      background_color: backgroundColor,
      text_color: textColor,
      ...(options?.created_by ? { created_by: options.created_by } : {}),
      created_at: now
    };

    // Race-safe: tag_definitions is unique on (tenant, tag_text, tagged_type). A
    // concurrent creator's row wins silently (ON CONFLICT DO NOTHING) and we
    // re-read it. Catching a 23505 instead would not work: a failed insert
    // aborts the enclosing Postgres transaction, so the re-read could not run.
    await db.table('tag_definitions')
      .insert(definition)
      .onConflict(['tenant', 'tag_text', 'tagged_type'])
      .ignore();

    const stored = await db.table<TagDefinition>('tag_definitions')
      .where({
        tag_text: tagText,
        tagged_type: taggedType,
      })
      .first();

    return stored ?? definition;
  }

  /**
   * Create tag mapping
   */
  static async createTagMapping(
    tagId: string,
    taggedId: string,
    taggedType: TaggedEntityType,
    tenant: string,
    trx: Knex.Transaction,
    createdBy?: string
  ): Promise<TagMapping> {
    const db = tenantDb(trx, tenant);
    const mappingId = uuidv4();
    const now = new Date().toISOString();

    const mapping: TagMapping = {
      mapping_id: mappingId,
      tenant,
      tag_id: tagId,
      tagged_id: taggedId,
      tagged_type: taggedType,
      created_by: createdBy || null,
      created_at: now
    };

    await db.table('tag_mappings').insert(mapping);

    return mapping;
  }

  /**
   * Create a new tag with complete validation
   */
  static async createTag(
    input: CreateTagInput,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<CreateTagOutput> {
    // Validate input
    const validation = this.validateCreateTagInput(input);
    if (!validation.valid) {
      throw new Error(`Tag validation failed: ${validation.errors?.join('; ')}`);
    }

    const tagData = validation.data;

    // Get or create tag definition
    const definition = await this.getOrCreateTagDefinition(
      tagData.tag_text,
      tagData.tagged_type,
      tenant,
      trx,
      {
        board_id: tagData.board_id,
        background_color: tagData.background_color,
        text_color: tagData.text_color
      }
    );

    // Check if mapping already exists
    const existingMapping = await tenantDb(trx, tenant).table('tag_mappings')
      .where({
        tag_id: definition.tag_id,
        tagged_id: tagData.tagged_id,
        tagged_type: tagData.tagged_type,
      })
      .first();

    if (existingMapping) {
      return {
        tag_id: definition.tag_id,
        mapping_id: existingMapping.mapping_id,
        tag_text: definition.tag_text,
        tagged_id: tagData.tagged_id,
        tagged_type: tagData.tagged_type,
        tenant,
        created_at: existingMapping.created_at
      };
    }

    // Create mapping
    const mapping = await this.createTagMapping(
      definition.tag_id,
      tagData.tagged_id,
      tagData.tagged_type,
      tenant,
      trx,
      tagData.created_by
    );

    return {
      tag_id: definition.tag_id,
      mapping_id: mapping.mapping_id,
      tag_text: definition.tag_text,
      tagged_id: tagData.tagged_id,
      tagged_type: tagData.tagged_type,
      tenant,
      created_at: mapping.created_at
    };
  }

  /**
   * Get all tag definitions by type
   */
  static async getTagDefinitionsByType(
    taggedType: TaggedEntityType,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<TagDefinition[]> {
    return await tenantDb(trx, tenant).table<TagDefinition>('tag_definitions')
      .where({
        tagged_type: taggedType,
      })
      .orderBy('tag_text', 'asc');
  }

  /**
   * Get tags by entity
   */
  static async getTagsByEntity(
    entityId: string,
    entityType: TaggedEntityType,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<any[]> {
    const db = tenantDb(trx, tenant);
    const query = db.table('tag_mappings as tm');
    db.tenantJoin(query, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
    return await query
      .where({
        'tm.tagged_id': entityId,
        'tm.tagged_type': entityType,
      })
      .select(
        'tm.mapping_id',
        'td.tag_id',
        'td.tag_text',
        'td.background_color',
        'td.text_color',
        'td.board_id',
        'tm.tagged_id',
        'tm.tagged_type',
        'tm.created_by',
        'tm.created_at'
      );
  }

  /**
   * Delete tag mapping
   */
  static async deleteTagMapping(
    mappingId: string,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<void> {
    await tenantDb(trx, tenant).table('tag_mappings')
      .where({
        mapping_id: mappingId,
      })
      .delete();
  }

  /**
   * Update tag definition
   */
  static async updateTagDefinition(
    tagId: string,
    updates: {
      tag_text?: string;
      background_color?: string | null;
      text_color?: string | null;
      board_id?: string | null;
    },
    tenant: string,
    trx: Knex.Transaction
  ): Promise<void> {
    const now = new Date().toISOString();

    await tenantDb(trx, tenant).table('tag_definitions')
      .where({
        tag_id: tagId,
      })
      .update({
        ...updates,
        updated_at: now
      });
  }

  /**
   * Check if tag exists for entity
   */
  static async tagExistsForEntity(
    tagText: string,
    entityId: string,
    entityType: TaggedEntityType,
    tenant: string,
    trx: Knex.Transaction
  ): Promise<boolean> {
    const db = tenantDb(trx, tenant);
    const query = db.table('tag_mappings as tm');
    db.tenantJoin(query, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
    const result = await query
      .where({
        'td.tag_text': tagText,
        'tm.tagged_id': entityId,
        'tm.tagged_type': entityType,
      })
      .count('* as count')
      .first();

    return parseInt(String(result?.count || 0), 10) > 0;
  }

  /**
   * Get or create a tag for PSA Customer tracking
   */
  static async ensurePSACustomerTag(
    clientId: string,
    tenant: string,
    trx: Knex.Transaction,
    createdBy?: string
  ): Promise<CreateTagOutput> {
    return await this.createTag(
      {
        tag_text: 'PSA Customer',
        tagged_id: clientId,
        tagged_type: 'client',
        created_by: createdBy || 'system'
      },
      tenant,
      trx
    );
  }
}
