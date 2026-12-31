/**
 * The page edge of a section that replaces the main menu (billing, inventory):
 * the shell gives those none, so the section's layout brings it once for every page in it.
 */
export default function SectionPageEdge({ children }: Readonly<{ children: React.ReactNode }>) {
  return <div className="flex min-h-full shrink-0 flex-col px-page-edge pt-page-top pb-page-edge">{children}</div>;
}
