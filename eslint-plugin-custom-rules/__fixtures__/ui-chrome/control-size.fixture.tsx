import { Button } from '@alga-psa/ui/components/Button';
import { cn } from '@alga-psa/ui/lib/utils';

export function ControlSizeVariants({ open }) {
  return (
    <>
      <Button className="h-8" />
      <Button className="min-h-control" />
      <Button className="p-2" />
      <Button className="px-2" />
      <Button className="py-1" />
      <Button className="!pt-1" />
      <Button className="sm:pb-[3px]" />
      <Button className="h-6 w-6" />
      <Button variant="link" className="h-auto" />
      <Button className="w-full py-2" />
      <CreateButton className={`flex ${open ? 'h-7' : ''} text-sm`} />
      <Input className="pr-10" />
      <SearchInput className="pl-8" />
      <Input className={cn('w-full', open && 'h-9')} />
      <TextArea className="min-h-[120px]" />
      <TextArea style={{ minHeight: 120, width: '50%' }} />
      <CustomSelect triggerClassName="h-control-sm" />
      <ClientPicker triggerButtonClassName="h-9" />
      <DateTimeField className="py-1" />
      <Card className="p-4" />
      <Card className="p-0" />
      <CardContent className="p-0" />
      <CardHeader className="pb-head" />
      <Dialog className="h-[85vh]" />
      <DialogContent className="p-6" />
      <Drawer style={{ paddingTop: 8 }} />
      <Button className="size-6" />
    </>
  );
}

const ROW_BUTTON = 'h-8 w-full';

export function ControlSizeFromConstant() {
  return <Button className={`${ROW_BUTTON} font-normal`} />;
}
