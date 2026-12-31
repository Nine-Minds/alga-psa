import { Input } from '@alga-psa/ui/components/Input';

// Six date and time fields of the browser.
export function NativeDates({ isDate, value, onChange }) {
  return (
    <>
      <input type="date" value={value} onChange={onChange} />
      <Input id="start" type={'datetime-local'} value={value} onChange={onChange} />
      <Input id="time" type="time" value={value} onChange={onChange} />
      <Input id="value" type={isDate ? 'date' : 'text'} value={value} onChange={onChange} />
      <input type="month" value={value} onChange={onChange} />
      <input type="week" value={value} onChange={onChange} />
    </>
  );
}
