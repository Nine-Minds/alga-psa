'use client';

export function useEmailConversationReopenAvailability(_editorOpen: boolean): boolean {
  return false;
}

export function EmailConversationReopenSetting(_props: {
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return null;
}
