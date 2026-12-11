/**
 * Source-of-truth: survey-project-closed email template.
 *
 * Same layout and copy table as the ticket variant (surveyTicketClosed.cjs),
 * with project wording and the project subject tokens.
 */

const { buildSurveyTemplate } = require('./surveyTicketClosed.cjs');

const TEMPLATE_NAME = 'SURVEY_PROJECT_CLOSED';
const SUBTYPE_NAME = 'survey-project-closed';

const PROJECT_TOKENS = {
  titleVar: '{{project_name}}',
  numberVar: '{{project_number}}',
  closedAtVar: '{{project_closed_at}}',
  closedAtName: 'project_closed_at',
  intro: (c) => c.projectIntro,
  badgePrefix: (c) => c.projectBadgePrefix,
};

function getTemplate() {
  return buildSurveyTemplate({
    templateName: TEMPLATE_NAME,
    subtypeName: SUBTYPE_NAME,
    tokens: PROJECT_TOKENS,
  });
}

module.exports = { TEMPLATE_NAME, SUBTYPE_NAME, PROJECT_TOKENS, getTemplate };
