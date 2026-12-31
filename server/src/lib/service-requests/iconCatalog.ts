export interface ServiceRequestIconOption {
  value: string;
  label: string;
}

export const SERVICE_REQUEST_ICON_OPTIONS: ServiceRequestIconOption[] = [
  { value: 'file-text', label: 'General request' },
  { value: 'user-plus', label: 'New user' },
  { value: 'user-minus', label: 'Offboarding' },
  { value: 'shield-check', label: 'Security' },
  { value: 'key-round', label: 'Access' },
  { value: 'laptop', label: 'Laptop' },
  { value: 'monitor', label: 'Workstation' },
  { value: 'printer', label: 'Printer' },
  { value: 'hard-drive', label: 'Storage' },
  { value: 'server', label: 'Server' },
  { value: 'network', label: 'Network' },
  { value: 'wifi', label: 'Wi-Fi' },
  { value: 'app-window', label: 'Software' },
  { value: 'mail', label: 'Email' },
  { value: 'phone', label: 'Phone' },
  { value: 'folder-open', label: 'Shared files' },
  { value: 'badge-help', label: 'Help' },
];
