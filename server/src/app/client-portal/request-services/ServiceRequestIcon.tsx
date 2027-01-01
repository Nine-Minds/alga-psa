import React from 'react';
import {
  AlertCircle,
  AppWindow,
  BadgeHelp,
  Calendar,
  CheckCircle,
  Clock,
  Cloud,
  Cpu,
  Database,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  HardDrive,
  HelpCircle,
  Key,
  KeyRound,
  Laptop,
  Lock,
  Mail,
  Monitor,
  Network,
  Paperclip,
  Phone,
  Printer,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Users,
  Wifi,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

const SERVICE_REQUEST_ICON_MAP: Record<string, LucideIcon> = {
  AlertCircle,
  AppWindow,
  BadgeHelp,
  Calendar,
  CheckCircle,
  Clock,
  Cloud,
  Cpu,
  Database,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  HardDrive,
  HelpCircle,
  Key,
  KeyRound,
  Laptop,
  Lock,
  Mail,
  Monitor,
  Network,
  Paperclip,
  Phone,
  Printer,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Users,
  Wifi,
  Wrench,
};

interface ServiceRequestIconProps {
  iconName?: string | null;
  className?: string;
}

function toLucideExportName(iconName: string): string {
  return iconName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}

export function ServiceRequestIcon({
  iconName,
  className = 'h-4 w-4',
}: ServiceRequestIconProps) {
  const normalizedName =
    typeof iconName === 'string' && iconName.trim().length > 0
      ? toLucideExportName(iconName.trim())
      : '';
  const IconComponent =
    (normalizedName && SERVICE_REQUEST_ICON_MAP[normalizedName]) ||
    FileText;

  return <IconComponent className={className} aria-hidden={true} />;
}
