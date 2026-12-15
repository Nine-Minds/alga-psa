import type { Metadata } from 'next';

// Public, token-in-URL surface: the URL is a bearer credential. Keep it out of search indexes and
// Referer headers (middleware sets the matching response headers too).
export const metadata: Metadata = {
  title: 'Equipment acceptance',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

// Intentionally no portal chrome: no nav, no session-bound providers.
export default function PublicAcceptanceLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <main className="min-h-screen bg-background text-foreground">{children}</main>;
}
