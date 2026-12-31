import msgraph from '@alga-psa/emulator-msgraph';
import googleCalendar from '@alga-psa/emulator-google-calendar';
import qbo from '@alga-psa/emulator-qbo';
import smtpSink from '@alga-psa/emulator-smtp-sink';
import webhookSink from '@alga-psa/emulator-webhook-sink';
import stripe from '@alga-psa/emulator-stripe';
import xero from '@alga-psa/emulator-xero';
import threecx from '@alga-psa/emulator-threecx';
import yeastar from '@alga-psa/emulator-yeastar';
import levelio from '@alga-psa/emulator-levelio';
import huntress from '@alga-psa/emulator-huntress';
import action1 from '@alga-psa/emulator-action1';
import avalara from '@alga-psa/emulator-avalara';
import salesbuildr from '@alga-psa/emulator-salesbuildr';
import algapay from '@alga-psa/emulator-algapay';
import zoomPhone from '@alga-psa/emulator-zoom-phone';
import type { EmulatorPackage } from '@alga-psa/emulator-host';

/**
 * Emulators a stock `algasim` container serves. The e2e workflow pins this
 * catalog exactly, so a new emulator only joins it in the same change that
 * updates that pin.
 */
export const DEFAULT_EMULATORS: EmulatorPackage[] = [
  msgraph as EmulatorPackage,
  googleCalendar as EmulatorPackage,
  qbo as EmulatorPackage,
  webhookSink as EmulatorPackage,
  smtpSink as EmulatorPackage,
  stripe as EmulatorPackage,
  xero as EmulatorPackage,
  threecx as EmulatorPackage,
  yeastar as EmulatorPackage,
  levelio as EmulatorPackage,
  huntress as EmulatorPackage,
  action1 as EmulatorPackage,
  salesbuildr as EmulatorPackage,
  zoomPhone as EmulatorPackage,
];

/**
 * Emulators with no AlgaPSA caller in the running product yet. The CLI serves
 * them only when named in `ALGASIM_OPT_IN` (comma-separated ids).
 */
export const OPT_IN_EMULATORS: EmulatorPackage[] = [algapay as EmulatorPackage, avalara as EmulatorPackage];

/** Every emulator in the suite. New emulators register in one of the lists above. */
export const SUITE_EMULATORS: EmulatorPackage[] = [...DEFAULT_EMULATORS, ...OPT_IN_EMULATORS];

/**
 * The default emulators plus each opt-in emulator named in `optIn`
 * (a comma-separated id list, e.g. the `ALGASIM_OPT_IN` env var).
 * Unknown ids throw so a typo never silently drops an emulator.
 */
export function selectEmulators(optIn: string | undefined): EmulatorPackage[] {
  const requested = (optIn ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const selected = [...DEFAULT_EMULATORS];
  for (const id of requested) {
    const emulator = OPT_IN_EMULATORS.find((candidate) => candidate.id === id);
    if (!emulator) {
      const known = OPT_IN_EMULATORS.map((candidate) => candidate.id).join(', ');
      throw new Error(`ALGASIM_OPT_IN names unknown emulator "${id}" (opt-in emulators: ${known})`);
    }
    if (!selected.includes(emulator)) {
      selected.push(emulator);
    }
  }
  return selected;
}
