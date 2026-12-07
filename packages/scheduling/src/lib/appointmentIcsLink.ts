import {
  getAppointmentIcsSigningSecret,
  signAppointmentIcsToken,
} from './appointmentIcsSigning';

// NOTE: this module must NEVER be marked 'use server' — minting a signed public
// ICS URL is a privileged server-side capability used only by trusted appointment
// notification code, never a client-callable server action.

/**
 * Generate a signed public ICS calendar download link for a schedule entry.
 */
export async function generateICSLink(scheduleEntry: {
  entry_id: string;
  scheduled_start: string;
  scheduled_end: string;
  title: string;
}): Promise<string> {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  const url = `${baseUrl}/api/calendar/appointment/${scheduleEntry.entry_id}.ics`;
  const secret = await getAppointmentIcsSigningSecret();
  if (!secret) {
    // Fail closed: without a signing secret no valid token can be minted, and
    // the route will refuse unsigned requests. Return the unsigned URL rather
    // than breaking the appointment email flow outright.
    console.error('[ICS Link] No signing secret available; generated ICS link will be rejected');
    return url;
  }
  const token = await signAppointmentIcsToken(secret, scheduleEntry.entry_id);
  return `${url}?token=${token}`;
}
