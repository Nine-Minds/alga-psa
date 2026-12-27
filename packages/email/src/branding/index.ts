/**
 * Email white-labeling: a pure palette engine shared by the settings panel, the
 * apply action and the template editor. Nothing here touches the database or
 * the network, so it runs unchanged in the browser and on the server.
 */

export * from './types';
export { STOCK_EMAIL_PALETTE, NON_PALETTE_TEMPLATE_COLORS } from './stockPalette';
export { isDarkEmailHeader, isDarkSurface, isHexColor, normalizeHex, relativeLuminance } from './color';
export { resolveEmailPalette, DEFAULT_BADGE_ALPHA, type ResolvableEmailPalette } from './resolveEmailPalette';
export {
  applyEmailPalette,
  containsEmailPaletteTokens,
  extractColorLiterals,
  stripColorLiterals,
} from './applyEmailPalette';
export {
  classifyTenantTemplate,
  withoutBrandAssets,
  copiedFromSystemRowFor,
  type ClassifiableTemplate,
  type ClassifyTenantTemplateInput,
  type CopiedFromTemplates,
} from './classifyTenantTemplate';
export { supersededStockRows, supersededSystemRowsFor } from './supersededSurveyStock';
export { addGradientFallback, stripGradientFallback } from './gradientFallback';
export { suggestEmailPalette, type SuggestEmailPaletteInput } from './suggestEmailPalette';
export {
  applyBrandLogo,
  brandLogoCid,
  containsBrandAttribution,
  decorateBrandedHtml,
  findBrandLogoCid,
  parseBrandLogoVariant,
  pickBrandLogoVariant,
  readBrandDecoration,
  removeBrandLogo,
  resolveBrandLogoForPreview,
  stripBrandAttribution,
  BRAND_LOGO_CIDS,
  BRAND_LOGO_MARKER,
  type BrandAttributionStripOptions,
  type BrandDecorationOptions,
  type BrandLogo,
  type BrandLogoPreviewUrls,
} from './brandAssets';
export {
  planEmailBrandingApply,
  planEmailBrandingRemoval,
  type BrandableSystemRow,
  type BrandableTenantRow,
  type EmailBrandingApplyPlan,
  type EmailBrandingApplyPlanInput,
  type EmailBrandingApplyScope,
  type EmailBrandingSkipReason,
  type PlannedTemplateInsert,
  type PlannedTemplateSkip,
  type PlannedTemplateUpdate,
} from './planEmailBrandingApply';
export {
  previewEmailBrandingApply,
  type EmailBrandingPreview,
  type EmailBrandingPreviewAction,
  type EmailBrandingPreviewInput,
} from './previewEmailBrandingApply';
export { brandDecorator, decoratorFor, resolveBrandDecoration } from './brandDecorator';
export { deriveTemplate, type DerivableTemplate } from './deriveTemplate';
export { missingTemplateVariables, templateVariables } from './templateVariables';
export { readBrandLogo, readEmailBrandingPalette } from './readEmailBrandingPalette';
