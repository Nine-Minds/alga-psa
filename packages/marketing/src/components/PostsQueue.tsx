'use client';

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { dateFromString } from '@alga-psa/ui/lib/dateInput';
import { Share2 } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  ColumnDefinition,
  IMarketingCampaign,
  IMarketingChannel,
  IMarketingContent,
  ISocialPostQueueItem,
  SocialPostTargetStatus,
} from '@alga-psa/types';
import { getSocialPostQueue, skipPostTarget } from '../actions/postActions';
import { CreatePostDialog } from './CreatePostDialog';
import { ReschedulePostDialog } from './ReschedulePostDialog';
import { MarkPublishedDialog } from './MarkPublishedDialog';
import { CopyTextButton } from './CopyTextButton';
import { PostTargetStatusBadge } from './StatusBadge';
import { formatDateTime } from './format';

const STATUS_OPTIONS: SocialPostTargetStatus[] = [
  'scheduled',
  'awaiting-manual-publish',
  'published',
  'skipped',
  'expired',
];

export function PostsQueue({
  initialItems,
  channels,
  campaigns,
  content,
}: {
  initialItems: ISocialPostQueueItem[];
  channels: IMarketingChannel[];
  campaigns: IMarketingCampaign[];
  content: IMarketingContent[];
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const router = useRouter();
  const pathname = usePathname();
  const [createOpen, setCreateOpen] = useState(false);
  const [rescheduleFor, setRescheduleFor] = useState<ISocialPostQueueItem | null>(null);
  const [markFor, setMarkFor] = useState<ISocialPostQueueItem | null>(null);

  // Allow /msp/marketing/posts?create=1 to deep-link the create dialog (used by the calendar page).
  useEffect(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('create') === '1') {
      setCreateOpen(true);
    }
  }, []);

  const all = t('marketing.posts.filters.all', 'All');
  const list = useListController({
    id: 'marketing-posts',
    filters: [
      selectFilter({
        key: 'status',
        name: t('marketing.posts.filters.status', 'Status'),
        all: 'all' as const,
        options: [
          { value: 'all', label: all },
          ...STATUS_OPTIONS.map((value) => ({ value, label: t(`marketing.posts.status.${value}`, value) })),
        ],
      }),
      selectFilter({
        key: 'channelId',
        name: t('marketing.posts.filters.channel', 'Channel'),
        all: 'all',
        options: [{ value: 'all', label: all }, ...channels.map((channel) => ({ value: channel.channel_id, label: channel.name }))],
      }),
      selectFilter({
        key: 'campaignId',
        name: t('marketing.posts.filters.campaign', 'Campaign'),
        all: 'all',
        options: [{ value: 'all', label: all }, ...campaigns.map((campaign) => ({ value: campaign.campaign_id, label: campaign.name }))],
      }),
      dateFilter({ key: 'from', name: t('marketing.posts.filters.dateFrom', 'Scheduled from') }),
      dateFilter({ key: 'to', name: t('marketing.posts.filters.dateTo', 'Scheduled to') }),
    ],
    fetch: async ({ values: { status, channelId, campaignId, from, to } }) => {
      // Whole scheduled days: from = local start of day, to = end of that day.
      const endDay = dateFromString(to);
      endDay?.setDate(endDay.getDate() + 1);
      const rows = await getSocialPostQueue({
        status: status === 'all' ? undefined : status,
        channel_id: channelId === 'all' ? undefined : channelId,
        campaign_id: campaignId === 'all' ? undefined : campaignId,
        date_from: dateFromString(from)?.toISOString(),
        date_to: endDay?.toISOString(),
      });
      return { rows, total: rows.length };
    },
    initial: {
      rows: initialItems,
      total: initialItems.length,
      query: { search: '', values: { status: 'all', channelId: 'all', campaignId: 'all', from: '', to: '' }, page: 1, pageSize: 10 },
    },
  });
  const { rows: items, refresh } = list;

  const handleSkip = async (targetId: string) => {
    try {
      await skipPostTarget(targetId);
      toast.success(t('marketing.calendar.toast.skipped', 'Skipped'));
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const columns: ColumnDefinition<ISocialPostQueueItem>[] = [
    {
      title: t('marketing.posts.columns.content', 'Content'),
      dataIndex: 'content_title',
      kind: 'name',
      render: (value: string) => (
        <span className="font-medium text-[rgb(var(--color-text-800))]">{value}</span>
      ),
    },
    { title: t('marketing.posts.columns.channel', 'Channel'), dataIndex: 'channel_name', kind: 'text', keep: 3 },
    {
      title: t('marketing.posts.columns.campaign', 'Campaign'),
      dataIndex: 'campaign_name',
      kind: 'text',
      keep: 4,
      render: (value: string | null) => value ?? '—',
    },
    {
      title: t('marketing.posts.columns.scheduled', 'Scheduled'),
      dataIndex: 'scheduled_at',
      kind: 'date',
      keep: 2,
      render: (value: string | null) => formatDateTime(value),
    },
    {
      title: t('marketing.posts.columns.status', 'Status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 1,
      render: (value: SocialPostTargetStatus) => <PostTargetStatusBadge status={value} />,
    },
    {
      title: t('marketing.posts.columns.actions', 'Actions'),
      dataIndex: 'target_id',
      kind: 'actions',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '520px',
      sortable: false,
      render: (_value: string, record: ISocialPostQueueItem) => (
        <div className="flex flex-wrap items-center gap-toolbar">
          <CopyTextButton id={`marketing-posts-copy-${record.target_id}`} text={record.rendered_text} />
          {record.status === 'awaiting-manual-publish' && (
            <>
              <Button
                id={`marketing-posts-mark-${record.target_id}`}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setMarkFor(record)}
              >
                {t('marketing.posts.markPublished.confirm', 'Mark published')}
              </Button>
              <Button
                id={`marketing-posts-skip-${record.target_id}`}
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void handleSkip(record.target_id)}
              >
                {t('marketing.posts.skip', 'Skip')}
              </Button>
            </>
          )}
          {(record.status === 'scheduled' || record.status === 'awaiting-manual-publish') && (
            <Button
              id={`marketing-posts-reschedule-${record.target_id}`}
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setRescheduleFor(record)}
            >
              {t('marketing.posts.reschedule', 'Reschedule')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <ListPage>
      <ListPageHeading
        title={t('marketing.posts.title', 'Posts')}
        actions={
          <CreateButton id="marketing-posts-new" type="button" onClick={() => setCreateOpen(true)} label={t('marketing.posts.new', 'New post')} />
        }
      />

      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {items.length === 0 ? !list.loading && (
            <EmptyState
              icon={<Share2 className="h-6 w-6" />}
              title={t('marketing.posts.emptyTitle', 'No posts yet')}
              description={t(
                'marketing.posts.emptyBody',
                'Create a post from your content library and it will appear in this queue.'
              )}
              action={
                <CreateButton id="marketing-posts-empty-new" type="button" size="sm" onClick={() => setCreateOpen(true)} label={t('marketing.posts.new', 'New post')} />
              }
            />
          ) : (
            <DataTable data={items} columns={columns} pagination={false} />
          )}
        </ListCardBody>
      </ListCard>

      <CreatePostDialog
        isOpen={createOpen}
        onClose={() => {
          setCreateOpen(false);
          // Clear the ?create=1 deep link so refresh/back doesn't reopen it.
          if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('create') === '1') {
            router.replace(pathname);
          }
        }}
        content={content}
        channels={channels.filter((channel) => channel.is_active)}
        campaigns={campaigns}
        onCompleted={() => {
          refresh();
          router.refresh();
        }}
      />
      <ReschedulePostDialog
        item={rescheduleFor}
        isOpen={rescheduleFor != null}
        onClose={() => setRescheduleFor(null)}
        onCompleted={() => refresh()}
      />
      <MarkPublishedDialog
        target={markFor}
        isOpen={markFor != null}
        onClose={() => setMarkFor(null)}
        onCompleted={() => refresh()}
      />
    </ListPage>
  );
}
