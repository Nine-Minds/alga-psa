import { describe, expect, it } from 'vitest';
import { cleanReplyFileName, fileNameCarriesReplyRouting } from '../../../../packages/email-conversations/src/replyRouting';

const hex = '0123456789abcdef'.repeat(4);
const address = 'alga-tc1.3f2b8c1e-9a4d-4e2b-8f10-5c6d7e8f9a0b';

describe('file names that carry reply routing', () => {
  it.each([
    ['the token', `notes-tc1:${hex}.txt`, 'notes-.txt'],
    ['the token in capitals', `notes TC1:${hex.toUpperCase()}.txt`, 'notes .txt'],
    ['an underscore for its colon', `notes tc1_${hex}.txt`, 'notes .txt'],
    ['a dash for its colon', `notes tc1-${hex}.txt`, 'notes .txt'],
    ['an encoded colon', `notes tc1%3A${hex}.txt`, 'notes .txt'],
    ['no colon at all', `notes tc1${hex}.txt`, 'notes .txt'],
    ['a token cut short', `notes tc1:${hex.slice(0, 16)}.txt`, 'notes .txt'],
    ['a control character inside the token', `notes tc1:\u0000${hex}.txt`, 'notes .txt'],
    ['two tokens', `notes tc1:${hex} tc1:${hex}.txt`, 'notes  .txt'],
    ['the message address', `bounce <${address}@example.test>.eml`, 'bounce <>.eml'],
    ['an encoded address', `bounce ${address}%40example.test`, 'bounce'],
    ['the address without its domain', `bounce ${address}.eml`, 'bounce .eml'],
  ])('removes %s', (_what, name, shown) => {
    expect(fileNameCarriesReplyRouting(name)).toBe(true);
    expect(cleanReplyFileName(name)).toBe(shown);
  });

  it.each([`tc1:${hex}`, `tc1:${hex}.eml`, `${address}@example.test`, '', ' .. ', '/'])(
    'leaves no name from %j', (name) => {
      expect(cleanReplyFileName(name)).toBe('');
    });

  it.each(['quote.pdf', 'bad/name.txt', 'tc1 minutes.txt', 'Ünïcode 報告.docx', '.env'])('keeps %j', (name) => {
    expect(fileNameCarriesReplyRouting(name)).toBe(false);
    expect(cleanReplyFileName(name)).toBe(name);
  });

  it('drops control characters, lone surrogates and direction overrides, and limits the length', () => {
    expect(cleanReplyFileName(' a\u0000b\uD800c\u202Egpj.exe\u2066\n ')).toBe('abcgpj.exe');
    expect(cleanReplyFileName(`${'n'.repeat(300)}.txt`)).toBe('n'.repeat(120));
    // Cut by character, so a pair of surrogates is never split.
    expect(cleanReplyFileName('😀a'.repeat(100))).toBe('😀a'.repeat(60));
  });
});
