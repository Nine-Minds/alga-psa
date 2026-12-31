'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { ClipboardList } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition, IMarketingCampaign, IMarketingCaptureForm } from '@alga-psa/types';
import { CaptureFormDialog } from './CaptureFormDialog';
import { copyToClipboard } from './format';

export function CaptureFormsList({
  items,
  campaigns,
}: {
  items: IMarketingCaptureForm[];
  campaigns: IMarketingCampaign[];
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const router = useRouter();
  const tenant = useTenant();
  const [dialogFor, setDialogFor] = useState<IMarketingCaptureForm | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const campaignName = (campaignId?: string | null) =>
    campaigns.find((campaign) => campaign.campaign_id === campaignId)?.name ?? '—';

  const captureUrl = (slug: string) =>
    `${typeof window !== 'undefined' ? window.location.origin : ''}/api/marketing/capture/${tenant ?? '{tenant}'}/${slug}`;

  const handleCopyUrl = async (slug: string) => {
    const ok = await copyToClipboard(captureUrl(slug));
    if (ok) {
      toast.success(t('marketing.forms.toast.urlCopied', 'Capture URL copied'));
    } else {
      toast.error(t('marketing.posts.toast.copyFailed', 'Could not copy to clipboard'));
    }
  };

  const columns: ColumnDefinition<IMarketingCaptureForm>[] = [
    {
      title: t('marketing.forms.columns.name', 'Name'),
      dataIndex: 'name',
      kind: 'name',
      render: (value: string) => (
        <span className="font-medium text-[rgb(var(--color-text-800))]">{value}</span>
      ),
    },
    {
      title: t('marketing.forms.columns.slug', 'Slug'),
      dataIndex: 'slug',
      kind: 'identifier',
      keep: 4,
      render: (value: string) => (
        <code className="rounded bg-[rgb(var(--color-border-100))] px-1.5 py-0.5 text-xs text-[rgb(var(--color-text-700))]">
          {value}
        </code>
      ),
    },
    {
      title: t('marketing.forms.columns.campaign', 'Campaign'),
      dataIndex: 'campaign_id',
      kind: 'text',
      keep: 3,
      render: (value: string | null) => campaignName(value),
    },
    {
      title: t('marketing.forms.columns.status', 'Status'),
      dataIndex: 'is_active',
      kind: 'status',
      keep: 1,
      sortable: false,
      render: (value: boolean, record: IMarketingCaptureForm) => (
        <div className="flex items-center gap-1.5">
          <Badge variant={value ? 'success' : 'default-muted'} size="sm">
            {value ? t('marketing.forms.active', 'active') : t('marketing.forms.inactive', 'inactive')}
          </Badge>
          {record.creates_suggestion && (
            <Badge variant="info" size="sm">
              {t('marketing.forms.createsSuggestion', 'suggestion')}
            </Badge>
          )}
        </div>
      ),
    },
    {
      title: t('marketing.forms.columns.captureUrl', 'Capture URL'),
      dataIndex: 'form_id',
      kind: 'longText',
      keep: 2,
      sortable: false,
      render: (_value: string, record: IMarketingCaptureForm) => (
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs text-[rgb(var(--color-text-400))]">
            {`/api/marketing/capture/${tenant ?? '{tenant}'}/${record.slug}`}
          </span>
          <Button
            id={`marketing-forms-copy-${record.form_id}`}
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void handleCopyUrl(record.slug)}
          >
            {t('marketing.forms.copyUrl', 'Copy')}
          </Button>
        </div>
      ),
    },
    {
      title: t('marketing.forms.columns.actions', 'Actions'),
      dataIndex: 'updated_at',
      kind: 'actions',
      keep: 'always',
      sortable: false,
      render: (_value: string, record: IMarketingCaptureForm) => (
        <Button
          id={`marketing-forms-edit-${record.form_id}`}
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setDialogFor(record);
            setDialogOpen(true);
          }}
        >
          {t('marketing.actions.edit', 'Edit')}
        </Button>
      ),
    },
  ];

  return (
    <ListPage>
      <ListPageHeading
        title={t('marketing.forms.title', 'Capture forms')}
        actions={
          <CreateButton
            id="marketing-forms-new"
            type="button"
            onClick={() => {
              setDialogFor(null);
              setDialogOpen(true);
            }}
            label={t('marketing.forms.new', 'New form')}
          />
        }
      />

      {items.length === 0 ? (
        <EmptyState
          icon={<ClipboardList className="h-6 w-6" />}
          title={t('marketing.forms.emptyTitle', 'No capture forms yet')}
          description={t(
            'marketing.forms.emptyBody',
            'Public forms turn inbound leads into contacts — and optionally into opportunity suggestions.'
          )}
          action={
            <CreateButton
              id="marketing-forms-empty-new"
              type="button"
              size="sm"
              onClick={() => {
                setDialogFor(null);
                setDialogOpen(true);
              }}
              label={t('marketing.forms.new', 'New form')}
            />
          }
        />
      ) : (
        <DataTable data={items} columns={columns} pagination={false} />
      )}

      <CaptureFormDialog
        item={dialogFor}
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        campaigns={campaigns}
        onCompleted={() => router.refresh()}
      />
    </ListPage>
  );
}
