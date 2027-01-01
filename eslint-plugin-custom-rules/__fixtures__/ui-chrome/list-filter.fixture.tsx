import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';

// Seven hand-made filter controls, one per line, on both sides of the table.
export function ListFilterVariants({ t, rows, columns }) {
  return (
    <>
      <SearchInput value="" />
      <Input type="search" />
      <Input placeholder={t('clients.searchPlaceholder', { defaultValue: 'Name or email' })} />
      <Button id="reset-filters-button"><span>Reset</span></Button>
      <DataTable data={rows} columns={columns} />
      <input placeholder="Filter by client" />
      <button type="button">Clear filters</button>
      <Button aria-label={t('actions.clearSearch')} />
    </>
  );
}
