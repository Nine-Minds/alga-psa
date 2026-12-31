import { TextEditor } from '@alga-psa/ui/editor';
import { cn } from '@alga-psa/ui/lib/utils';

// Four classes that reach inside the editor.
export function EditorLooks({ flat }) {
  return (
    <>
      <div className="mt-2 [&_.bn-editor]:!px-0 [&_.editor-paper]:p-1"><TextEditor /></div>
      <TextEditor className={cn('w-full', flat && '[&_.editor-paper]:border-0')} />
      <style>{`.note .bn-editor { padding: 0; }`}</style>
    </>
  );
}
