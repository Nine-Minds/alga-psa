import { Input } from '@alga-psa/ui/components/Input';

// Every line is a raw tick box or radio, or may become one.
export const choices = ({ multiple, setOn }) => [
  <input type="checkbox" onChange={(event) => setOn(event.target.checked)} />,
  <input type="radio" name="plan" />,
  <Input type="checkbox" />,
  <Input type={'radio'} />,
  <input type={multiple ? 'checkbox' : 'radio'} />,
  <input type={(multiple ? 'checkbox' : 'text') as string} />,
  <input type={`checkbox`} />,
  <input type="CHECKBOX" />,
  <Input type={multiple ? `RaDiO` : 'text'} />,
];
