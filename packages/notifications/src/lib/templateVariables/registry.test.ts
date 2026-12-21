import { createRequire } from "node:module";
import path from "node:path";
import Handlebars from "handlebars";
import { describe, expect, it } from "vitest";
import inventory from "../../../../../docs/plans/2026-07-17-email-template-variables-inventory.json";
import {
  getSampleDataForPreview,
  previewConditionPredicate,
  replaceTemplateSampleVariables,
} from "../templateSampleData";
import { getNestedTemplateExampleData } from "./exampleData";
import { templateVariableRegistry } from "./registry";
import { sharedBlockSeed, templateVariableSeed } from "./seed";

type TemplateModule = {
  getTemplate: () => {
    templateName: string;
    translations: Array<{
      language: string;
      subject: string;
      htmlContent: string;
      textContent: string;
    }>;
  };
};

const require = createRequire(import.meta.url);
const repositoryRoot = path.resolve(__dirname, "../../../../..");

describe("email template variable registry", () => {
  it("adds plain detail arrays only to the existing closed-ticket contract", () => {
    const variables = templateVariableRegistry["ticket-closed"].variables;
    for (const name of ["assets", "materials", "timeEntries"]) {
      expect(variables.find(variable => variable.path === `ticket.${name}`)?.type).toBe("array");
      for (const [template, entry] of Object.entries(templateVariableRegistry)) {
        if (template !== "ticket-closed" && template !== "ticket-closed-client") {
          expect(entry.variables.some(variable => variable.path === `ticket.${name}`)).toBe(false);
        }
      }
    }
    // The client variant may only carry client-audience detail variables: the
    // asset subtree, the work-history time blocks and the client's own hour-block
    // balance. Material rates and billed state stay MSP-only and are projected
    // out of client renderings.
    const clientVariables = templateVariableRegistry["ticket-closed-client"].variables;
    expect(clientVariables.find(variable => variable.path === "ticket.assets")?.type).toBe("array");
    expect(clientVariables.find(variable => variable.path === "ticket.timeEntries")?.type).toBe("array");
    expect(clientVariables.some(variable => variable.path === "ticket.remainingBlockHours")).toBe(true);
    for (const name of ["materials", "materialsTotal"]) {
      expect(clientVariables.some(variable => variable.path === `ticket.${name}`)).toBe(false);
    }
    expect(variables.some(variable => /ticket\.(assets|materials|time)Html/.test(variable.path))).toBe(false);
    expect(templateVariableRegistry["ticket-closed-internal"]).toBeUndefined();
    const data = getNestedTemplateExampleData("ticket-closed");
    const html = Handlebars.compile(
      "{{#each ticket.timeEntries}}{{date}} | {{technician}} | {{worked}} | {{billable}}{{/each}}",
      { strict: true },
    )(data);
    expect(html).toBe("06/10/2025 | Jane Smith | 1 hr, 30 min | 1 hr");
  });

  it("previews the scheduled report with its delivery fields and optional link", () => {
    const modulePath = path.join(repositoryRoot,
      "server/migrations/utils/templates/email/reports/scheduledReport.cjs");
    const template = (require(modulePath) as TemplateModule).getTemplate();
    const data = getNestedTemplateExampleData(template.templateName);
    expect(Object.keys(data).sort()).toEqual([
      "companyName", "currentYear", "recipientName", "reportLink", "reportTitle", "reportWindow", "scheduleName",
    ]);
    for (const translation of template.translations) {
      const render = Handlebars.compile(translation.htmlContent, { strict: true });
      expect(render(data)).toContain("Northwind Services");
      expect(render(data)).toContain("https://app.example.com/msp/reports/");
      expect(render({ ...data, reportLink: "" })).not.toContain("/msp/reports/");
    }
  });

  it("keeps the generated seed in sync with the inventory", () => {
    expect(templateVariableSeed).toEqual(inventory.categories.map((category) => ({
      category: category.category,
      templates: category.templates.map((template) => ({
        templateName: template.templateName,
        variables: template.variables,
      })),
    })));
    expect(sharedBlockSeed).toEqual(inventory.synthesis.sharedBlocks);
  });

  it("records the corrected contracts and inferred templates", () => {
    expect(
      Object.values(templateVariableRegistry).filter(
        (entry) => entry.contractInferred,
      ),
    ).toHaveLength(8);
    expect(
      templateVariableRegistry["credit-expiring"].variables.map(
        (variable) => variable.path,
      ),
    ).toContain("client.name");
    expect(
      templateVariableRegistry["credit-expiring"].variables.map(
        (variable) => variable.path,
      ),
    ).not.toContain("company.name");
    expect(
      templateVariableRegistry.SURVEY_TICKET_CLOSED.variables.find(
        (variable) => variable.path === "rating_buttons_html",
      )?.type,
    ).toBe("raw-html");
  });

  it("types every description rendition as raw-html so the editor inserts triple braces", () => {
    for (const templateName of Object.keys(templateVariableRegistry)) {
      for (const variable of templateVariableRegistry[templateName].variables) {
        if (
          variable.path !== "ticket.description" &&
          variable.path !== "ticket.descriptionHtml"
        )
          continue;
        expect(variable.type, `${templateName}/${variable.path}`).toBe(
          "raw-html",
        );
      }
    }
  });

  it("types the mention comment body as raw HTML for template insertion", () => {
    expect(
      templateVariableRegistry["user-mentioned"].variables.find(
        variable => variable.path === "comment.contentHtml",
      )?.type,
    ).toBe("raw-html");
  });

  it("strictly renders every locale using registry examples", () => {
    const templates = inventory.categories.flatMap(
      (category) => category.templates,
    );
    expect(Object.keys(templateVariableRegistry)).toHaveLength(
      templates.length,
    );

    for (const inventoryTemplate of templates) {
      const modulePath = path.join(
        repositoryRoot,
        inventoryTemplate.sourceFile,
      );
      const template = (require(modulePath) as TemplateModule).getTemplate();
      const exampleData = getNestedTemplateExampleData(template.templateName);

      expect(
        templateVariableRegistry[template.templateName],
        template.templateName,
      ).toBeDefined();
      for (const translation of template.translations) {
        const context = `${template.templateName}/${translation.language}`;
        expect(
          () =>
            Handlebars.compile(translation.subject, { strict: true })(
              exampleData,
            ),
          context,
        ).not.toThrow();
        expect(
          () =>
            Handlebars.compile(translation.htmlContent, { strict: true })(
              exampleData,
            ),
          context,
        ).not.toThrow();
        expect(
          () =>
            Handlebars.compile(translation.textContent, { strict: true })(
              exampleData,
            ),
          context,
        ).not.toThrow();
      }
    }
  });

  it("leaves no placeholder unresolved in the editor preview or a test send", () => {
    for (const inventoryTemplate of inventory.categories.flatMap(
      (category) => category.templates,
    )) {
      const template = (
        require(path.join(repositoryRoot, inventoryTemplate.sourceFile)) as TemplateModule
      ).getTemplate();
      for (const translation of template.translations) {
        // The test send additionally gates conditionals on the sample keys.
        const sampleData = getSampleDataForPreview(
          template.templateName,
          `${translation.htmlContent}\n${translation.textContent}`,
          translation.subject,
        );
        const pieces = [
          translation.subject,
          translation.htmlContent,
          translation.textContent,
        ];
        for (const show of [
          previewConditionPredicate(template.templateName),
          previewConditionPredicate(template.templateName, sampleData),
        ]) {
          const rendered = pieces
            .map((piece) => replaceTemplateSampleVariables(piece, sampleData, show))
            .join("\n");
          expect(
            [...rendered.matchAll(/\{{2,3}[^{}]+\}{2,3}/g)].map((match) => match[0]),
            `${template.templateName}/${translation.language}`,
          ).toEqual([]);
        }
      }
    }
  });

  it("shows a sample ticket description but omits it when the ticket came from email", () => {
    const templateName = "ticket-created-client";
    const entry = inventory.categories.flatMap(({ templates }) => templates)
      .find((template) => template.templateName === templateName);
    if (!entry) throw new Error(`Missing template inventory entry: ${templateName}`);
    const template = (
      require(path.join(repositoryRoot, entry.sourceFile)) as TemplateModule
    ).getTemplate();
    const preview = template.translations.find((translation) => translation.language === "en")!;
    const sampleData = getSampleDataForPreview(templateName, `${preview.htmlContent}\n${preview.textContent}`);
    for (const [source, descriptionKey] of [
      [preview.htmlContent, "ticket.descriptionHtml"],
      [preview.textContent, "ticket.description"],
    ]) {
      for (const show of [
        previewConditionPredicate(templateName),
        previewConditionPredicate(templateName, sampleData),
      ]) {
        expect(replaceTemplateSampleVariables(source, sampleData, show)).toContain(sampleData[descriptionKey]);
      }
      const emailOriginData = { ...sampleData, "ticket.fromEmail": "true" };
      expect(replaceTemplateSampleVariables(source, emailOriginData)).not.toContain(sampleData[descriptionKey]);
    }
  });
});
