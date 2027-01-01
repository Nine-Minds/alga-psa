/**
 * Which "Need help?" lines the client portal may print. Pure data, kept apart
 * from tenantSupportContact.ts so the settings form (a client component) can
 * share the shape without pulling the database lookup into the browser bundle.
 *
 * The panel is opt-in: an existing portal keeps showing nothing until someone
 * ticks a box under Settings -> Client Portal -> Branding, and the address in
 * particular is a tall multi-line block nobody gets by surprise.
 */
export interface TenantSupportContactDisplay {
  phone: boolean;
  email: boolean;
  address: boolean;
}

export const SUPPORT_CONTACT_DISPLAY_NONE: TenantSupportContactDisplay = {
  phone: false,
  email: false,
  address: false,
};

/** Settings are a JSONB bag, so only literal `true` turns a line on. */
export function parseSupportContactDisplay(value: unknown): TenantSupportContactDisplay {
  const input = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

  return {
    phone: input.phone === true,
    email: input.email === true,
    address: input.address === true,
  };
}
