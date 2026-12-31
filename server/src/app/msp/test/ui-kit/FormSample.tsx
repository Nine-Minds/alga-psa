'use client';

import React, { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormRow, FormSection } from '@alga-psa/ui/components/FormSection';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';
import { TextEditor } from '@alga-psa/ui/editor';

const OPTIONS = [
  { value: 'managed', label: 'Managed services' },
  { value: 'project', label: 'Project work' },
];

/** Every kind of control in the shared frame. Four fields are required, to fill the pinned box. */
function SampleFields({ id }: { id: string }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState('');
  const [service, setService] = useState('');
  const [hours, setHours] = useState<number | undefined>();
  const [price, setPrice] = useState<number | undefined>();
  const [day, setDay] = useState<Date | undefined>();
  const [start, setStart] = useState<Date | undefined>();
  const [time, setTime] = useState('');
  const [renews, setRenews] = useState(false);
  const [notify, setNotify] = useState(false);

  return (
    <>
      <FormSection title="Contract" description="What the client signed and when it starts.">
        <FormField label="Contract name" required help="The client sees it on every invoice." error={name.trim() ? null : 'Enter a contract name.'}>
          <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} placeholder="Managed services 2027" />
        </FormField>
        <FormRow>
          <FormField label="Kind" required error={kind ? null : 'Select a kind.'}>
            <CustomSelect id={`${id}-kind`} options={OPTIONS} value={kind} onValueChange={setKind} placeholder="Select a kind" />
          </FormField>
          <FormField label="Service">
            <SearchableSelect id={`${id}-service`} options={OPTIONS} value={service} onChange={setService} placeholder="Select a service" />
          </FormField>
        </FormRow>
        <FormRow columns={3}>
          <FormField label="Start date" required error={day ? null : 'Select a start date.'}>
            <DatePicker id={`${id}-day`} value={day} onChange={setDay} />
          </FormField>
          <FormField label="First visit">
            <DateTimePicker id={`${id}-visit`} value={start} onChange={setStart} />
          </FormField>
          <FormField label="Daily report">
            <TimePicker id={`${id}-time`} value={time} onChange={setTime} />
          </FormField>
        </FormRow>
      </FormSection>
      <FormSection title="Price" description="What an hour costs, and what happens at the end of the term.">
        <FormRow>
          <FormField label="Hours per month" required error={hours ? null : 'Enter the hours per month.'} warnings={hours && hours > 200 ? ['That is more than one person works in a month.'] : []}>
            <NumericInput id={`${id}-hours`} value={hours} onChange={setHours} />
          </FormField>
          <FormField label="Hourly rate">
            <CurrencyInput id={`${id}-price`} value={price} onChange={setPrice} />
          </FormField>
        </FormRow>
        <FormField label="Renew by itself" layout="inline" help="The contract starts again when its term ends.">
          <Switch id={`${id}-renews`} checked={renews} onCheckedChange={setRenews} />
        </FormField>
        <FormField label="Tell the client" layout="inline">
          <Checkbox id={`${id}-notify`} checked={notify} onChange={(event) => setNotify(event.target.checked)} />
        </FormField>
      </FormSection>
      <FormSection title="Notes" description="Anything a colleague has to know.">
        <FormField label="Summary">
          <TextArea id={`${id}-summary`} placeholder="One or two sentences" />
        </FormField>
        <FormField label="Details" help="The toolbar shows under the text while you type.">
          <TextEditor id={`${id}-details`} placeholder="Start typing…" />
        </FormField>
      </FormSection>
    </>
  );
}

/** A form with sections on the page and in a dialog. Press Save to see the pinned box. */
export function FormSample() {
  const [isOpen, setIsOpen] = useState(false);
  const close = () => setIsOpen(false);
  return (
    <>
      <Form id="form-sample" onSubmit={() => {}}>
        <SampleFields id="form-sample" />
        <FormActions
          id="form-sample"
          mode="edit"
          extra={<Button id="form-sample-dialog" variant="outline" onClick={() => setIsOpen(true)}>Open in a dialog</Button>}
        />
      </Form>
      <Dialog
        id="form-sample-popup"
        isOpen={isOpen}
        onClose={close}
        title="New contract"
        width="sections"
        footer={(
          <FormActions
            id="form-sample-popup"
            mode="create"
            form="form-sample-popup-form"
            onCancel={close}
            extra={<Button id="form-sample-popup-draft" variant="outline" onClick={close}>Save as draft</Button>}
          />
        )}
      >
        <Form id="form-sample-popup-form" onSubmit={close}>
          <SampleFields id="form-sample-popup" />
        </Form>
      </Dialog>
    </>
  );
}
