/**
 * Survey email templates: shared layout, template-rendered rating row.
 *
 * The survey email used to build its own document with off-palette colors and
 * code-built amber rating pills. These tests pin the three things that made it
 * look broken next to its siblings — the layout, the palette, and the rating
 * row that branding has to be able to reach — plus the narrow-screen geometry
 * of the ten-option row, which has no media query to fall back on.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import Handlebars from 'handlebars';

import { applyEmailPalette } from '../../../../../packages/email/src/branding/applyEmailPalette';
import { STOCK_EMAIL_PALETTE } from '../../../../../packages/email/src/branding/stockPalette';
import {
  buildRatingButtonsHtml,
  buildRatingOptions,
} from '../../../services/surveyRatingTiles';
import { normalizeRatingConfig } from '../../../../../packages/forms/src/formSchema';
import { DEFAULT_RATING_LABELS } from '../../../../../packages/ui/src/form-fields/ratingMarks';

const require = createRequire(import.meta.url);
const migrationsDir = path.resolve(__dirname, '../../../../migrations');

const surveyTicketClosed = require(path.join(
  migrationsDir,
  'utils/templates/email/surveys/surveyTicketClosed.cjs',
));
const surveyProjectClosed = require(path.join(
  migrationsDir,
  'utils/templates/email/surveys/surveyProjectClosed.cjs',
));
const constants = require(path.join(migrationsDir, 'utils/templates/_shared/constants.cjs'));

const SUPPORTED = constants.SUPPORTED_LANGUAGES as string[];

/** Palette tokens plus the neutrals the sibling client templates already use. */
const ALLOWED_COLORS = new Set(
  [
    constants.BRAND_PRIMARY,
    constants.BRAND_SECONDARY,
    constants.BRAND_DARK,
    constants.OUTER_BG,
    constants.FOOTER_BG,
    constants.CARD_BORDER,
    constants.INFO_BOX_BG,
    constants.INFO_BOX_BORDER,
    '#0f172a',
    '#1f2933',
    '#475467',
    '#eef2ff',
    '#ffffff',
  ].map((value: string) => value.toLowerCase()),
);

type Variant = {
  name: string;
  template: { templateName: string; translations: Array<{ language: string; subject: string; htmlContent: string; textContent: string }> };
  closedKey: 'ticket_closed_at' | 'project_closed_at';
  numberVar: string;
};

const VARIANTS: Variant[] = [
  {
    name: 'ticket',
    template: surveyTicketClosed.getTemplate(),
    closedKey: 'ticket_closed_at',
    numberVar: '{{ticket_number}}',
  },
  {
    name: 'project',
    template: surveyProjectClosed.getTemplate(),
    closedKey: 'project_closed_at',
    numberVar: '{{project_number}}',
  },
];

const SURVEY_URL = 'https://app.example.com/surveys/respond/sample-token';

function templateData(
  variant: Variant,
  { scale, ratingType, technician }: { scale: number; ratingType: string; technician?: string },
) {
  const labels = Object.fromEntries(
    Array.from({ length: scale }, (_, index) => [String(index + 1), `Label ${index + 1}`]),
  );
  const options = buildRatingOptions(SURVEY_URL, scale, ratingType, labels);
  return {
    tenant_name: 'Acme Support',
    ticket_number: 'TCK-1001',
    ticket_subject: 'Printer outage',
    project_number: 'PRJ-7',
    project_name: 'Office move',
    contact_name: 'Jane Smith',
    technician_name: technician ?? '',
    prompt_text: 'How would you rate your support experience?',
    thank_you_text: 'Thank you!',
    survey_url: SURVEY_URL,
    rating_scale: scale,
    rating_type: ratingType,
    rating_options: options,
    rating_compact: scale > 5,
    rating_low_label: options[0].label,
    rating_high_label: options[options.length - 1].label,
    rating_buttons_html: buildRatingButtonsHtml(options, scale),
    rating_links_text: options.map((option) => `${option.display}: ${option.url}`).join('\n'),
    [variant.closedKey]: '12 May 2026',
  } as Record<string, unknown>;
}

const renderEn = (variant: Variant, data: Record<string, unknown>) => {
  const translation = variant.template.translations.find((entry) => entry.language === 'en')!;
  return {
    html: Handlebars.compile(translation.htmlContent)(data),
    text: Handlebars.compile(translation.textContent, { noEscape: true })(data),
    subject: translation.subject,
  };
};

describe('survey email templates', () => {
  for (const variant of VARIANTS) {
    describe(variant.name, () => {
      it('ships every supported locale with the house subject pattern', () => {
        expect(variant.template.translations.map((entry) => entry.language).sort()).toEqual(
          [...SUPPORTED].sort(),
        );
        for (const translation of variant.template.translations) {
          expect(translation.subject, translation.language).toContain(' • ');
          expect(translation.subject.endsWith('}}'), translation.language).toBe(true);
        }
      });

      it('is built on the shared layout, not its own document', () => {
        const { html } = renderEn(variant, templateData(variant, { scale: 5, ratingType: 'emojis' }));
        expect(html).toContain(constants.BRAND_GRADIENT);
        expect(html).toContain('max-width:600px');
        expect(html).toContain('Powered by AlgaPSA');
        expect(html).toContain('Feedback Request');
        // The old bespoke document's giveaways.
        expect(html).not.toContain('#f8fafc');
        expect(html).not.toContain('#f1f5f9');
        expect(html).not.toContain('#2563eb');
        expect(html).not.toContain('#fbbf24');
      });

      it('uses only palette tokens and the sibling neutrals', () => {
        const { html } = renderEn(variant, templateData(variant, { scale: 10, ratingType: 'emojis' }));
        const literals = (html.match(/#[0-9a-f]{3,8}\b/gi) ?? []).map((value) => value.toLowerCase());
        const unexpected = [...new Set(literals)].filter((value) => !ALLOWED_COLORS.has(value));
        expect(unexpected).toEqual([]);
      });

      for (const scale of [3, 5, 10]) {
        for (const ratingType of ['emojis', 'stars', 'numbers']) {
          it(`renders the rating row from the stored template at ${scale} points / ${ratingType}`, () => {
            const data = templateData(variant, { scale, ratingType });
            const { html, text } = renderEn(variant, data);
            const options = data.rating_options as Array<{ display: string; url: string }>;

            for (const option of options) {
              // Handlebars escapes the '=' in ?rating=N as &#x3D;, which every
              // client decodes back in an href; the URL is still the link.
              expect(html).toContain(Handlebars.escapeExpression(option.url));
              expect(html).toContain(option.display);
            }
            // One tile per option, and no pre-built block smuggled back in.
            // (the shared layout has its own centred wrapper cell)
            expect(html.split('<td align="center" valign="top"').length - 1).toBe(scale);
            expect(html).not.toContain(data.rating_buttons_html);

            // The plain-text fallback list belongs to the text part only.
            expect(html).not.toContain(data.rating_links_text as string);
            expect(text).toContain(`${options[0].display}: ${options[0].url}`);
            expect(text.split('\n').filter((line) => line.includes('?rating=')).length).toBe(scale);

            // Tiles carry the palette tokens, so branding can recolor them.
            expect(html).toContain(constants.INFO_BOX_BG);
            expect(html).toContain(constants.INFO_BOX_BORDER);
            expect(html).toContain(constants.BRAND_DARK);
          });
        }
      }

      it('hides the Assigned To row when the subject has no technician', () => {
        const unassigned = renderEn(variant, templateData(variant, { scale: 5, ratingType: 'emojis' }));
        expect(unassigned.html).not.toContain('Assigned To');
        expect(unassigned.text).not.toContain('Assigned To');

        const assigned = renderEn(
          variant,
          templateData(variant, { scale: 5, ratingType: 'emojis', technician: 'Alex Doe' }),
        );
        expect(assigned.html).toContain('Assigned To');
        expect(assigned.html).toContain('Alex Doe');
      });

      it('prints the Closed date it was handed, not an ISO timestamp', () => {
        const { html } = renderEn(variant, templateData(variant, { scale: 5, ratingType: 'emojis' }));
        expect(html).toContain('12 May 2026');
        expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      });

      it('drops the Closed line from both parts when there is no closed date', () => {
        const data = { ...templateData(variant, { scale: 5, ratingType: 'emojis' }), [variant.closedKey]: '' };
        const { html, text } = renderEn(variant, data);
        expect(html).not.toContain('Closed');
        expect(text).not.toContain('Closed');
      });

      it('offers one fallback link instead of a wall of raw URLs', () => {
        const { html } = renderEn(variant, templateData(variant, { scale: 10, ratingType: 'emojis' }));
        const bodyAfterRow = html.slice(html.indexOf('Pick a rating'));
        expect(bodyAfterRow).toContain('Buttons not working?');
        expect(bodyAfterRow).toContain('Open the survey');
      });
    });
  }

  describe('ten-point row on a phone', () => {
    const variant = VARIANTS[0];
    const { html } = renderEn(variant, templateData(variant, { scale: 10, ratingType: 'emojis' }));
    const row = html.slice(html.indexOf('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%'), html.indexOf('Pick a rating'));

    it('keeps all ten tiles on one line at every viewport', () => {
      // Ten equal percentage cells with no spacing and no horizontal padding:
      // the row compresses instead of wrapping, and there is no media query to
      // rescue it in Outlook.
      expect(html.match(/width="10%"/g)?.length).toBe(10);
      expect(row).toContain('cellspacing="0"');
      expect(row).not.toContain('@media');
      expect(row).not.toContain('display:inline-block');
      expect(row).not.toContain('display:flex');
      expect(row).not.toContain('display:grid');
    });

    it('still clears the 22px mark at 360px and at 320px', () => {
      const markSize = Number(/font-size:(\d+)px;line-height:1\.1/.exec(row)![1]);
      expect(markSize).toBe(22);
      // The shared layout's body cell has 32px of padding a side.
      for (const viewport of [360, 320]) {
        const perTile = (viewport - 64) / 10;
        expect(perTile).toBeGreaterThanOrEqual(markSize);
      }
    });

    it('explains the ends of the scale under the row', () => {
      expect(html).toContain('1 = Label 1');
      expect(html).toContain('10 = Label 10');
    });
  });

  describe('tenant branding', () => {
    const variant = VARIANTS[0];
    const tenantPalette = {
      ...STOCK_EMAIL_PALETTE,
      primary: '#0b7285',
      dark: '#073b4c',
      // Stock footerBg and infoBoxBg are the same literal, so a real palette
      // moves both together; the rewrite resolves the collision in that order.
      footerBg: '#e3fafc',
      infoBoxBg: '#e3fafc',
      infoBoxBorder: '#99e9f2',
    };

    it('recolors the rating tiles when a tenant applies a palette', () => {
      const { html } = renderEn(variant, templateData(variant, { scale: 5, ratingType: 'emojis' }));
      const branded = applyEmailPalette(html, STOCK_EMAIL_PALETTE, tenantPalette);

      expect(branded).toContain('background:#e3fafc');
      expect(branded).toContain('1px solid #99e9f2');
      expect(branded).toContain('color:#073b4c');
      expect(branded).not.toContain(constants.INFO_BOX_BORDER);
      // Emoji and neutral text survive the rewrite untouched.
      expect(branded).toContain('😞');
      expect(branded).toContain('#475467');
    });

    it('still renders a tenant copy customised around rating_buttons_html', () => {
      const data = templateData(variant, { scale: 10, ratingType: 'emojis' });
      const customized = '<p>{{prompt_text}}</p>{{{rating_buttons_html}}}<p>{{survey_url}}</p>';
      const rendered = Handlebars.compile(customized)(data);

      expect(rendered).toContain('background:#f8f5ff');
      expect(rendered).toContain('width="10%"');
      expect(rendered.match(/<td align="center" valign="top"/g)?.length).toBe(10);
      expect(rendered).toContain('font-size:22px');
    });
  });
});

describe('score wording under the tiles', () => {
  const variant = VARIANTS[0];
  const german = (score: number, scale: number) =>
    scale === 5 ? ['Sehr schlecht', 'Schlecht', 'Durchschnittlich', 'Gut', 'Ausgezeichnet'][score - 1] : undefined;

  /** What the send path hands the template, for one language of the stored row. */
  const dataFor = (labels: Record<string, string>, resolver?: typeof german) => {
    const config = normalizeRatingConfig({ type: 'emojis', scale: 5, labels }, resolver);
    const options = buildRatingOptions(SURVEY_URL, 5, 'emojis', config.labels!);
    return {
      ...templateData(variant, { scale: 5, ratingType: 'emojis' }),
      rating_options: options,
      rating_low_label: options[0].label,
      rating_high_label: options[options.length - 1].label,
      rating_buttons_html: buildRatingButtonsHtml(options, 5),
    };
  };

  it('prints a score the tenant never worded in the language of the body', () => {
    // Every tenant was seeded with our English table and the form migration
    // carried it over, so the label under the tile would otherwise read
    // "Very Poor" inside an otherwise German email.
    const { html } = renderEn(variant, dataFor({ ...DEFAULT_RATING_LABELS[5] }, german));

    expect(html).toContain('Sehr schlecht');
    expect(html).toContain('Ausgezeichnet');
    expect(html).not.toContain('Very Poor');
  });

  it('prints the wording the author typed, whatever language the body is in', () => {
    const { html } = renderEn(
      variant,
      dataFor({ ...DEFAULT_RATING_LABELS[5], '1': 'Ganz übel' }, german),
    );

    expect(html).toContain('Ganz übel');
    expect(html).not.toContain('Sehr schlecht');
  });
});

describe('survey send path', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../../services/surveyService.ts'),
    'utf-8',
  );

  it('words the score labels for the language of the row it renders', () => {
    // The labels, the marks and the pre-built HTML are all derived inside the
    // per-language callback, not once from the requested locale: a tenant with
    // an English-only copy of the template must not get German labels.
    expect(source).toContain('ratingDefaultLabelForLocale(templateLanguage)');
    expect(source).toMatch(/rating_options: options/);
    expect(source).not.toMatch(/rating_options: ratingOptions/);
  });

  it('keeps no local debug log of who was emailed', () => {
    // Every send used to append the contact's email address to a
    // survey-debug.log beside the process.
    expect(source).not.toContain('appendFileSync');
    expect(source).not.toContain('survey-debug.log');
    expect(source).not.toContain('appendDebug');
  });
});
