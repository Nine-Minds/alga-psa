/** The task API exposes markdown; the mobile viewer accepts BlockNote JSON. */
export function taskDescriptionContent(description: string | null): string | null {
  if (!description) return description;
  // Existing rich descriptions already carry their own block structure.
  try { if (typeof JSON.parse(description) === 'object') return description; } catch { /* markdown */ }
  const images = /!\[((?:\\.|[^\]\\])*)\]\((\/api\/documents\/(?:view|download)\/[0-9a-f-]{36}(?:\?[^)\s]*)?)\)/gi;
  const blocks: unknown[] = [];
  let offset = 0;
  const appendText = (text: string) => {
    if (text.trim()) for (const line of text.trim().split('\n')) blocks.push({
      type: 'paragraph', content: [{ type: 'text', text: line, styles: {} }],
    });
  };
  for (const match of description.matchAll(images)) {
    appendText(description.slice(offset, match.index));
    blocks.push({ type: 'image', props: { url: match[2], caption: match[1].replace(/\\(.)/g, '$1') } });
    offset = match.index! + match[0].length;
  }
  if (!offset) return description;
  appendText(description.slice(offset));
  return JSON.stringify(blocks);
}
