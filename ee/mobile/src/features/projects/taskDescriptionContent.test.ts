import { describe, expect, it } from 'vitest';
import { taskDescriptionContent } from './taskDescriptionContent';
import { parseTicketMobileRichTextDocument } from '../../../../../packages/tickets/src/lib/ticketRichText';
const url = '/api/documents/view/10000000-0000-4000-8000-000000000001';

describe('task description images in the mobile viewer', () => {
  it('preserves text-image-text order and multiple images', () => {
    const blocks = JSON.parse(taskDescriptionContent(`Before\n\n![Shot](${url})\n\nAfter\n\n![](${url})`)!);
    expect(blocks.map((block: any) => block.type)).toEqual(['paragraph', 'image', 'paragraph', 'image']);
    expect(blocks[0].content[0].text).toBe('Before');
    expect(blocks[1].props).toEqual({ url, caption: 'Shot' });
    expect(blocks[2].content[0].text).toBe('After');
  });
  it('renders image-only descriptions', () => {
    expect(JSON.parse(taskDescriptionContent(`![](${url})`)!)).toEqual([{ type: 'image', props: { url, caption: '' } }]);
  });
  it.each(['view', 'download'])('normalizes trusted absolute %s URLs for the native image bridge', endpoint => {
    const path = url.replace('/view/', `/${endpoint}/`) + '?inline=true#preview';
    const content = taskDescriptionContent(`Before\n\n![Shot](https://algapsa.com${path})\n\nAfter\n\n![](${url})`, 'https://algapsa.com/');
    const parsed = parseTicketMobileRichTextDocument(content);
    expect(parsed.sourceFormat).toBe('blocknote');
    expect(parsed.content).toMatchObject([
      { type: 'paragraph', content: [{ text: 'Before' }] },
      { type: 'image', props: { url: path, caption: 'Shot' } },
      { type: 'paragraph', content: [{ text: 'After' }] },
      { type: 'image', props: { url, caption: '' } },
    ]);
    expect(taskDescriptionContent(`![](https://algapsa.com${path})`, 'https://algapsa.com'))
      .toBe(taskDescriptionContent(`![](${path})`));
  });
  it.each([
    [`https://other.example${url}`, 'https://algapsa.com'],
    [`https://algapsa.com.evil.example${url}`, 'https://algapsa.com'],
    [`https://algapsa.com:8443${url}`, 'https://algapsa.com'],
    [`http://algapsa.com${url}`, 'https://algapsa.com'],
    [`https://user:password@algapsa.com${url}`, 'https://algapsa.com'],
    [`//algapsa.com${url}`, 'https://algapsa.com'],
    [`https://algapsa.com${url}`, undefined],
    [`https://algapsa.com${url}`, 'invalid-base'],
    ['https://algapsa.com/image.png', 'https://algapsa.com'],
  ])('preserves untrusted or unsupported markup: %s', (imageUrl, baseUrl) => {
    const text = `![External](${imageUrl})`;
    expect(taskDescriptionContent(text, baseUrl)).toBe(text);
  });
  it.each([null, '', 'Legacy text', '[{"type":"image","props":{"url":"image.png"}}]'])('preserves legacy/rich content: %s', content => {
    expect(taskDescriptionContent(content)).toBe(content);
  });
  it('does not turn arbitrary external markup into authenticated image requests', () => {
    const text = '![External](https://example.com/image.png)';
    expect(taskDescriptionContent(text)).toBe(text);
  });
});
