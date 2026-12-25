import type { ExpressionContext } from './expression-editor';
import type { TFunction } from 'i18next';
import {
  englishText,
  getWorkflowCaughtErrorSchema,
  getWorkflowMetaDescriptions,
} from './expression-editor/workflowMetaDescriptions';
import { inferTypeFromJsonSchema } from './mapping/typeCompatibility';
import type { WorkflowDataContext } from './mapping/MappingPanel';
import { isAssignedVarStepId, type JsonSchema } from './workflowDataContext';

export const buildWorkflowReferenceSourceTypeLookup = (
  ctx: WorkflowDataContext,
  payloadRootPath: string
): Map<string, string> => {
  const map = new Map<string, string>();

  const addField = (
    field: WorkflowDataContext['payload'][number],
    basePath: string
  ) => {
    const path = basePath ? `${basePath}.${field.name}` : field.name;
    if (field.type) {
      map.set(path, field.type);
    }
    field.children?.forEach((child) => addField(child, path));
  };

  ctx.payload.forEach((field) => addField(field, payloadRootPath));
  ctx.steps.forEach((stepOutput) => {
    const basePath = `vars.${stepOutput.saveAs}`;
    const outputType = inferTypeFromJsonSchema(stepOutput.outputSchema as JsonSchema);
    if (outputType) {
      map.set(basePath, outputType);
    } else if (!isAssignedVarStepId(stepOutput.stepId)) {
      map.set(basePath, 'object');
    }

    stepOutput.fields.forEach((field) => addField(field, basePath));
  });

  ctx.globals.meta.forEach((field) => addField(field, 'meta'));

  if (ctx.inCatchBlock) {
    ctx.globals.error.forEach((field) => addField(field, 'error'));
  }

  if (ctx.forEach?.itemVar) {
    map.set(ctx.forEach.itemVar, ctx.forEach.itemType ?? 'any');
  }
  if (ctx.forEach?.indexVar) {
    map.set(ctx.forEach.indexVar, 'number');
  }

  return map;
};

export const buildWorkflowReferenceExpressionContext = (
  ctx: WorkflowDataContext,
  t: TFunction = englishText
): ExpressionContext => {
  const metaDescriptions = getWorkflowMetaDescriptions(t);
  const varsProperties: Record<string, JsonSchema> = {};
  for (const stepOutput of ctx.steps) {
    varsProperties[stepOutput.saveAs] = stepOutput.outputSchema as JsonSchema;
  }

  const varsSchema: JsonSchema | undefined =
    Object.keys(varsProperties).length > 0
      ? { type: 'object', properties: varsProperties }
      : undefined;

  const metaSchema: JsonSchema = {
    type: 'object',
    properties: {
      state: { type: 'string', description: metaDescriptions.state },
      traceId: { type: 'string', description: metaDescriptions.traceId },
      tags: { type: 'object', description: metaDescriptions.tags },
    },
  };

  const errorSchema: JsonSchema | undefined = ctx.inCatchBlock
    ? (getWorkflowCaughtErrorSchema(t) as unknown as JsonSchema)
    : undefined;

  return {
    payloadSchema: ctx.payloadSchema as JsonSchema | undefined,
    varsSchema,
    metaSchema,
    errorSchema,
    inCatchBlock: ctx.inCatchBlock,
    forEachItemVar: ctx.forEach?.itemVar,
    forEachIndexVar: ctx.forEach?.indexVar,
  };
};
