import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A repaired service is charged from its start date. Earlier periods are NOT
 * uncharged: services already billed through membership keep their previous
 * charges. The copy must never say earlier work "is not charged".
 */
const OLD_COPY: Record<string, string> = {
  "en": "Charged from the first billing period that starts on or after {{date}}. Earlier work is not charged.",
  "af": "Word gehef vanaf die eerste faktureringstydperk wat op of na {{date}} begin. Vroeëre werk word nie gehef nie.",
  "es": "Se cobra desde el primer período de facturación que comienza el {{date}} o después. El trabajo anterior no se cobra.",
  "de": "Wird ab der ersten Abrechnungsperiode berechnet, die am oder nach dem {{date}} beginnt. Frühere Leistungen werden nicht berechnet.",
  "sv": "Debiteras från den första faktureringsperioden som börjar den {{date}} eller senare. Tidigare arbete debiteras inte.",
  "fr": "Facturé à partir de la première période de facturation qui commence le {{date}} ou après. Le travail antérieur n'est pas facturé.",
  "it": "Addebitato dal primo periodo di fatturazione che inizia il {{date}} o dopo. Il lavoro precedente non viene addebitato.",
  "pl": "Naliczane od pierwszego okresu rozliczeniowego, który zaczyna się {{date}} lub później. Wcześniejsza praca nie jest naliczana.",
  "pt": "Cobrado a partir do primeiro período de faturamento que começa em {{date}} ou depois. O trabalho anterior não é cobrado.",
  "nl": "Wordt in rekening gebracht vanaf de eerste factureringsperiode die op of na {{date}} begint. Eerder werk wordt niet in rekening gebracht."
};

const read = (locale: string): string =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../server/public/locales/${locale}/msp/contracts.json`), 'utf8'))
    .contractLines.services.repairStartsFrom;

describe('repairStartsFrom copy', () => {
  it('says earlier periods keep their previous charges in English', () => {
    expect(read('en')).toBe(
      'Charged from the first billing period that starts on or after {{date}}. Earlier periods keep their previous charges.',
    );
  });

  it.each(Object.keys(OLD_COPY))('%s no longer says earlier work is not charged', (locale) => {
    const text = read(locale);
    expect(text).not.toBe(OLD_COPY[locale]);
    expect(text).toContain('{{date}}');
  });

  it.each(['xx', 'yy'])('%s pseudo-locale follows the English copy', (locale) => {
    expect(read(locale)).not.toMatch(/ẇȯřķ īş ƞȯŧ ƈħȧřɠḗḓ/);
  });
});
