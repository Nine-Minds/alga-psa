import { z } from 'zod';

export const dashboardExternalPageSchema = z.object({
  id: z.string().uuid(),
  title: z.string().trim().min(1).max(80),
  url: z.string().trim().max(2048).transform((value, ctx) => {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
      return url.href;
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter an HTTPS URL without embedded credentials.' });
      return z.NEVER;
    }
  }),
  height: z.number().int().min(300).max(1200).default(600),
}).strict();
export const dashboardExternalPagesSchema = z.array(dashboardExternalPageSchema).max(5)
  .refine(pages => new Set(pages.map(page => page.id)).size === pages.length, 'Page IDs must be unique.');
export type DashboardExternalPage = z.infer<typeof dashboardExternalPageSchema>;

export function readDashboardExternalPages(value: unknown): DashboardExternalPage[] {
  try {
    const parsed = dashboardExternalPagesSchema.safeParse(typeof value === 'string' ? JSON.parse(value) : value);
    return parsed.success ? parsed.data : [];
  } catch { return []; }
}
