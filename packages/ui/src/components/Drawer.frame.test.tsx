/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Dialog, DialogFooter } from './Dialog';
import Drawer, { DrawerBack, DrawerFooter, DrawerHeader } from './Drawer';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

afterEach(cleanup);

const classesOf = (element: Element | null | undefined) => (element?.className ?? '').split(/\s+/);

describe('overlay frame', () => {
  it('gives a dialog and a drawer the same padding', () => {
    render(<Dialog isOpen onClose={() => {}} id="d" title="Dialog title"><p>In dialog</p></Dialog>);
    render(<Drawer isOpen onClose={() => {}} id="w" title="Drawer title"><p>In drawer</p></Drawer>);
    for (const text of ['In dialog', 'In drawer']) {
      expect(classesOf(screen.getByText(text).parentElement)).toEqual(expect.arrayContaining(['px-dialog-x', 'py-dialog-y']));
    }
    for (const text of ['Dialog title', 'Drawer title']) {
      const bar = screen.getAllByText(text).at(-1)!.parentElement;
      expect(classesOf(bar)).toEqual(expect.arrayContaining(['pl-dialog-x', 'py-dialog-y', 'border-b']));
    }
  });

  it('puts the header of the content in the title bar, in place of the title', () => {
    render(
      <Drawer isOpen onClose={() => {}} title="From the caller">
        <DrawerHeader title="Printer is down" actions={<button type="button">Edit</button>} />
        <p>Body</p>
      </Drawer>,
    );
    const heading = screen.getByRole('heading', { name: 'Printer is down' });
    expect(screen.getByText('Body').parentElement!.contains(heading)).toBe(false);
    expect(heading.closest('.border-b')!.contains(screen.getByRole('button', { name: 'Edit' }))).toBe(true);
    expect(screen.queryByRole('heading', { name: 'From the caller', level: 2 })?.className ?? 'sr-only').toContain('sr-only');
  });

  it('puts a way back into the title bar, before the title the content brings', () => {
    render(
      <Drawer isOpen onClose={() => {}}>
        <DrawerBack><button type="button">Back to notification</button></DrawerBack>
        <DrawerHeader title="#1024" />
      </Drawer>,
    );
    const back = screen.getByRole('button', { name: 'Back to notification' });
    const heading = screen.getByRole('heading', { name: '#1024' });
    expect(heading.closest('.border-b')!.contains(back)).toBe(true);
    expect(back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('pins the buttons of a dialog in the same row, inside and outside its content', () => {
    render(<Dialog isOpen onClose={() => {}} id="a" title="A" footer={<button type="button">Outside</button>}><p>A</p></Dialog>);
    render(
      <Dialog isOpen onClose={() => {}} id="b" title="B">
        <form><DialogFooter><button type="button">Inside</button></DialogFooter></form>
      </Dialog>,
    );
    for (const text of ['Outside', 'Inside']) {
      expect(classesOf(screen.getByText(text).parentElement)).toEqual(
        expect.arrayContaining(['border-t', 'px-dialog-x', 'py-dialog-y', 'justify-end', 'gap-toolbar']),
      );
    }
    expect(classesOf(screen.getByText('Inside').parentElement)).toEqual(
      expect.arrayContaining(['sticky', '-bottom-dialog-y', '-mx-dialog-x', '!-mb-dialog-y']),
    );
  });

  it('sets the row of buttons over the bottom padding of the scroll area', () => {
    // A sticky box stops at the padding of its scroll area; without the offset content shows under it.
    render(
      <Drawer isOpen onClose={() => {}} title="Edit contact">
        <form className="space-y-field"><DrawerFooter><button type="button">Save</button></DrawerFooter></form>
      </Drawer>,
    );
    expect(classesOf(screen.getByRole('button', { name: 'Save' }).parentElement)).toEqual(
      expect.arrayContaining(['sticky', '-bottom-dialog-y', '!-mb-dialog-y']),
    );
  });

  it('fills a phone window, whatever width it asks for', () => {
    render(<Drawer isOpen onClose={() => {}} title="By content"><p>A</p></Drawer>);
    render(<Drawer isOpen onClose={() => {}} title="By width" width="480px"><p>B</p></Drawer>);
    const [byContent, byWidth] = ['A', 'B'].map((text) => screen.getByText(text).closest<HTMLElement>('.fixed')!);
    expect(classesOf(byContent)).toEqual(expect.arrayContaining(['w-full', 'max-w-full', 'sm:w-fit', 'sm:max-w-[60vw]']));
    expect(classesOf(byWidth)).toEqual(expect.arrayContaining(['w-full', 'max-w-full', 'sm:w-[var(--drawer-width)]']));
    expect(byWidth.style.getPropertyValue('--drawer-width')).toBe('480px');
    expect(byWidth.style.width).toBe('');
  });

  it('is a plain heading and a plain row of buttons outside a drawer', () => {
    render(<><DrawerHeader title="Edit contact" /><DrawerFooter><button type="button">Save</button></DrawerFooter></>);
    expect(screen.getByRole('heading', { name: 'Edit contact' }).closest('.mb-head')).toBeTruthy();
    expect(classesOf(screen.getByRole('button', { name: 'Save' }).parentElement)).not.toContain('sticky');
  });
});
