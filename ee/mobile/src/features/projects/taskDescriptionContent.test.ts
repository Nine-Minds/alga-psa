import { describe, expect, it } from 'vitest';
import { taskDescriptionContent } from './taskDescriptionContent';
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
  it.each([null, '', 'Legacy text', '[{"type":"image","props":{"url":"image.png"}}]'])('preserves legacy/rich content: %s', content => {
    expect(taskDescriptionContent(content)).toBe(content);
  });
  it('does not turn arbitrary external markup into authenticated image requests', () => {
    const text = '![External](https://example.com/image.png)';
    expect(taskDescriptionContent(text)).toBe(text);
  });
});
