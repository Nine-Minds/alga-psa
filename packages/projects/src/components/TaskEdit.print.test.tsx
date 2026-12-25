/** @vitest-environment jsdom */
import React, { Suspense } from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/dynamic', () => ({ default: (loader: any) => React.lazy(async () => {
  const loaded = await loader();
  return typeof loaded === 'function' ? { default: loaded } : loaded;
}) }));
vi.mock('./TaskForm', () => ({ default: ({ printableHeader }: any) => (
  <div data-print-region><div className="app-print-section">{printableHeader}</div></div>
) }));
vi.mock('../context/ProjectDataSourceContext', () => ({ useProjectDataSource: () => ({}) }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: any) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ formatDate: () => '' }) };
});

import TaskEdit from './TaskEdit';

const image = (name: string) => ({ type: 'image', props: {
  url: `/api/documents/view/${name}`, caption: name, previewWidth: 420,
} });
const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] });

function renderTask(description: string | null, richText?: string | null) {
  return render(<Suspense fallback={null}><TaskEdit
    task={{ task_id: 'task', task_name: 'Printed task', description, description_rich_text: richText } as any}
    phase={{ phase_id: 'phase', phase_name: 'Phase' } as any}
    projectStatuses={[{ project_status_mapping_id: 'status' } as any]}
    users={[]} onClose={() => {}} onTaskUpdated={() => {}}
  /></Suspense>);
}

// Check the real print stylesheet against rendered DOM. jsdom does not apply
// @media print itself; in particular, editor images outside the header are hidden.
function expectPrintable(element: Element) {
  document.documentElement.classList.add('app-print-mode');
  const css = postcss.parse(readFileSync(path.resolve(__dirname, '../../../../server/src/app/print.css'), 'utf8'));
  css.walkAtRules('media', media => {
    if (media.params !== 'print') return;
    media.walkRules(rule => {
      if (!rule.nodes.some(node => node.type === 'decl' && node.prop === 'display' && node.value === 'none')) return;
      for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
        expect(ancestor.matches(rule.selector), `hidden by ${rule.selector}`).toBe(false);
      }
    });
  });
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.documentElement.classList.remove('app-print-mode'); });

describe('task description printing', () => {
  it('renders ordered text and nested images from the saved rich description', async () => {
    const blocks = [paragraph('Before screenshot'), image('first'), {
      ...paragraph('After screenshot'), children: [image('nested')],
    }];
    renderTask('Stale text projection', JSON.stringify(blocks));
    await waitFor(() => expect(document.querySelectorAll('.app-print-detail-header img')).toHaveLength(2));
    const header = document.querySelector('.app-print-detail-header')!;
    const images = [...header.querySelectorAll('img')];
    expect(images.map(img => img.getAttribute('src'))).toEqual(['/api/documents/view/first', '/api/documents/view/nested']);
    const before = screen.getByText('Before screenshot');
    const after = screen.getByText('After screenshot');
    expect(before.compareDocumentPosition(images[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(images[0].compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(after.compareDocumentPosition(images[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('Stale text projection')).toBeNull();
    images.forEach(expectPrintable);
  });

  it.each(['json', 'markdown'])('prints an image-only %s description', async format => {
    renderTask(format === 'json' ? JSON.stringify([image('only')]) : '![only](/api/documents/view/only)');
    await waitFor(() => expect(document.querySelectorAll('.app-print-detail-header img')).toHaveLength(1));
    expect(screen.getByText('Description')).toBeTruthy();
    expectPrintable(document.querySelector('.app-print-detail-header img')!);
  });

  it('preserves legacy plain text', async () => {
    renderTask('[URGENT] Fix the screen');
    expect(await screen.findByText('[URGENT] Fix the screen')).toBeTruthy();
    expect(document.querySelectorAll('img')).toHaveLength(0);
  });

  it('omits an empty description', async () => {
    renderTask(null);
    await screen.findByText('Printed task');
    expect(screen.queryByText('Description')).toBeNull();
  });
});
