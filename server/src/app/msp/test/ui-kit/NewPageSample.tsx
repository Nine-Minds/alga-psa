'use client';

import { useState } from 'react';
import { Eye, MoreVertical, Pencil, Search } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Input } from '@alga-psa/ui/components/Input';
import { ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { TextArea } from '@alga-psa/ui/components/TextArea';

/** The pieces of a page in the order of the guidelines, each with only the named sizes it offers. */
export function NewPageSample() {
  const id = 'new-page';
  const [dialogOpen, setDialogOpen] = useState(false);
  return (
    <div className="min-w-0 rounded-lg border border-[rgb(var(--color-border-200))] px-page-edge pb-page-edge pt-page-top">
      <ListPageHeading
        crumb={false}
        title="Contracts"
        subtitle="The heading row stands 8 px above the page."
        badges={<Badge size="sm">Draft</Badge>}
        actions={<CreateButton id={`${id}-create`} label="New contract" onClick={() => setDialogOpen(true)} />}
      />
      <div className="space-y-block">
        <div className="flex flex-wrap items-center gap-toolbar">
          <div className="w-60">
            <Input id={`${id}-search`} aria-label="Search" placeholder="Search" leadingAdornment={<Search className="h-4 w-4" />} containerClassName="mb-0" />
          </div>
          <Button id={`${id}-icon`} variant="outline" size="icon" aria-label="Edit"><Pencil className="h-4 w-4" /></Button>
          <p className="text-sm">Text with <Button id={`${id}-inline`} variant="link" size="inline">a link</Button> in it.</p>
        </div>

        <div className="grid gap-block md:grid-cols-2">
          <Card>
            <CardHeader className="flex-row items-center justify-between gap-toolbar space-y-0">
              <CardTitle>Form</CardTitle>
              <Button id={`${id}-icon-xs`} variant="ghost" size="icon-xs" aria-label="Edit the form"><Pencil className="h-4 w-4" /></Button>
            </CardHeader>
            <CardContent className="space-y-field">
              <FormField label="Key">
                <Input
                  id={`${id}-key`}
                  type="password"
                  trailingAdornment={<Button id={`${id}-show-key`} variant="icon" size="icon-bare" aria-label="Show key"><Eye className="h-4 w-4" /></Button>}
                />
              </FormField>
              <FormField label="Short note"><TextArea id={`${id}-few`} minLines="few" placeholder="Opens at 4 lines" /></FormField>
              <FormField label="Long text"><TextArea id={`${id}-many`} minLines="many" placeholder="Opens at 6 lines" /></FormField>
            </CardContent>
          </Card>

          <div className="space-y-block">
            <Card>
              <CardContent flush>
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Name</TableHead><TableHead className="text-right">Actions</TableHead></TableRow>
                  </TableHeader>
                  <TableBody>
                    {['First', 'Second'].map((name) => (
                      <TableRow key={name}>
                        <TableCell>{name}</TableCell>
                        <TableCell className="text-right">
                          <Button id={`${id}-menu-${name.toLowerCase()}`} variant="ghost" size="icon-xs" aria-label={`Menu of ${name}`}><MoreVertical className="h-4 w-4" /></Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            <Card>
              <CardContent flush>
                {['First choice', 'Second choice'].map((name) => (
                  <Button key={name} id={`${id}-${name.toLowerCase().replace(' ', '-')}`} variant="ghost" size="row">{name}</Button>
                ))}
              </CardContent>
            </Card>
            <Card className="p-card text-sm">A card without parts takes p-card, p-tile or p-empty.</Card>
          </div>
        </div>
      </div>

      <Dialog
        id={`${id}-dialog`}
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title="New contract"
        tall
        footer={<FormActions id={`${id}-dialog`} mode="create" onCancel={() => setDialogOpen(false)} onSave={() => setDialogOpen(false)} />}
      >
        <div className="space-y-field">
          <FormField label="Name"><Input id={`${id}-name`} /></FormField>
          <p className="text-sm">A tall dialog keeps 85% of the window height, and only this part scrolls.</p>
        </div>
      </Dialog>
    </div>
  );
}
