const UNAVAILABLE = {
  success: false as const,
  error: 'Microsoft Teams integration is only available in Enterprise Edition.',
};

type ActionContext = { tenant: string };

export async function getTeamsBrandingSettingsImpl(_user: unknown, _context: ActionContext) {
  return UNAVAILABLE;
}

export async function previewTeamsBrandingIconImpl(_user: unknown, _context: ActionContext, _formData: FormData) {
  return UNAVAILABLE;
}

export async function saveTeamsBrandingSettingsImpl(_user: unknown, _context: ActionContext, _formData: FormData) {
  return UNAVAILABLE;
}
