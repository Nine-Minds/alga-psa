import { Input } from '@alga-psa/ui/components/Input';

export function NumberFields({ isCount, hours, setHours, setForm }) {
  const handleInputChange = (event) => {
    setForm({ [event.target.name]: parseInt(event.target.value, 10) });
  };
  return (
    <>
      <Input type="number" value={hours} onChange={(e) => setHours(Number(e.target.value))} />
      <input type="number" value={hours} onChange={(e) => setHours(parseFloat(e.target.value) || 0)} />
      <Input type={'number'} value={hours} onChange={handleInputChange} />
      <Input value={hours} onChange={(e) => setHours(Number.parseInt(e.target.value || '0', 10))} />
      <Input value={hours} onChange={(e) => setHours(Math.max(1, Number.parseFloat(e.currentTarget.value)))} />
      <Input value={hours} onChange={(e) => setHours(e.target.value ? Number(e.target.value.trim()) : undefined)} />
      <Input value={hours} onChange={(e) => setHours(parseInt((e.target as HTMLInputElement).value))} />
      <Input value={hours} onBlur={(e) => setHours(Number(e.target?.value))} />
      <Input type={isCount ? 'number' : 'text'} value={hours} onChange={handleInputChange} />
      <input type={isCount ? 'text' : ('number' as const)} value={hours} onChange={handleInputChange} />
      <Input inputMode="decimal" value={hours} onChange={handleInputChange} />
      <Input inputMode={isCount ? 'decimal' : undefined} value={hours} onChange={handleInputChange} />
      <input inputMode={isCount && 'decimal'} value={hours} onChange={handleInputChange} />
    </>
  );
}
