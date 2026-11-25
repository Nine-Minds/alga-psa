// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
const save = vi.hoisted(() => vi.fn());
vi.mock('@/lib/actions/dashboardExternalPagesActions', () => ({ saveDashboardExternalPages: save }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => options.defaultValue }) }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ variant: _v, size: _s, ...props }: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <div>{children}</div>, CardContent: ({ children }: any) => <div>{children}</div>, CardHeader: ({ children }: any) => <div>{children}</div>, CardTitle: ({ children }: any) => <h3>{children}</h3> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <p>{children}</p> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: ({ isOpen, children }: any) => isOpen ? <div role="dialog">{children}</div> : null, DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div> }));
import ExternalPages from '@/components/dashboard/ExternalPages';
const page = { id: '11111111-1111-4111-8111-111111111111', title: 'Backups', url: 'https://backup.example.test/', height: 600 };
beforeEach(() => { save.mockReset().mockImplementation(async pages => ({ success: true, pages })); });
describe('dashboard external page controls', () => {
  it('requires HTTPS, saves the page, and offers a separate-tab fallback', async () => {
    render(<ExternalPages initialPages={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add page' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Backups' } });
    fireEvent.change(screen.getByLabelText('HTTPS URL'), { target: { value: 'javascript:alert(1)' } });
    expect(screen.getByRole('button', { name: 'Save page' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('HTTPS URL'), { target: { value: page.url } });
    fireEvent.click(screen.getByRole('button', { name: 'Save page' }));
    const link = await screen.findByRole('link', { name: 'Open in new tab' });
    expect(link).toHaveAttribute('href', page.url);
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByTitle('Backups')).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    expect(save.mock.calls[0][0][0]).toMatchObject({ title: 'Backups', url: page.url });
  });
  it('keeps the panel when removing it fails to save', async () => {
    save.mockRejectedValueOnce(new Error('database unavailable'));
    render(<ExternalPages initialPages={[page]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove page: Backups' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not save'));
    expect(screen.getByTitle('Backups')).toBeInTheDocument();
  });
});
