'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { Target, X } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  ColumnDefinition,
  IMarketingCampaign,
  IMarketingCampaignFunnel,
  IMarketingCaptureForm,
  IMarketingSequence,
  ISocialPostQueueItem,
} from '@alga-psa/types';
import { getCampaignFunnel } from '../actions/campaignActions';
import { getSocialPostQueue } from '../actions/postActions';
import { listMarketingSequences } from '../actions/sequenceActions';
import { listCaptureForms } from '../actions/formActions';
import { CampaignDialog } from './CampaignDialog';
import { CampaignStatusBadge, PostTargetStatusBadge, SequenceStatusBadge } from './StatusBadge';
import { formatDate } from './format';

function FunnelStrip({ funnel }: { funnel: IMarketingCampaignFunnel }): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const stats: Array<{ key: string; label: string; value: number }> = [
    { key: 'posts_published', label: t('marketing.campaigns.funnel.postsPublished', 'Posts published'), value: funnel.posts_published },
    { key: 'emails_sent', label: t('marketing.campaigns.funnel.emailsSent', 'Emails sent'), value: funnel.emails_sent },
    { key: 'emails_opened', label: t('marketing.campaigns.funnel.emailsOpened', 'Opened'), value: funnel.emails_opened },
    { key: 'emails_clicked', label: t('marketing.campaigns.funnel.emailsClicked', 'Clicked'), value: funnel.emails_clicked },
    { key: 'forms_submitted', label: t('marketing.campaigns.funnel.formsSubmitted', 'Forms submitted'), value: funnel.forms_submitted },
    { key: 'suggestions_created', label: t('marketing.campaigns.funnel.suggestionsCreated', 'Suggestions'), value: funnel.suggestions_created },
    { key: 'suggestions_accepted', label: t('marketing.campaigns.funnel.suggestionsAccepted', 'Accepted'), value: funnel.suggestions_accepted },
  ];
  return (
    <div className="grid grid-cols-2 gap-block sm:grid-cols-4 lg:grid-cols-7">
      {stats.map((stat) => (
        <div
          key={stat.key}
          className="rounded-md border border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] p-inset text-center"
        >
          <div className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{stat.value}</div>
          <div className="text-[10px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-400))]">
            {stat.label}
          </div>
        </div>
      ))}
    </div>
  );
}

export function CampaignsList({ items }: { items: IMarketingCampaign[] }): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const router = useRouter();
  const [dialogFor, setDialogFor] = useState<IMarketingCampaign | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selected, setSelected] = useState<IMarketingCampaign | null>(null);
  const [funnel, setFunnel] = useState<IMarketingCampaignFunnel | null>(null);
  const [campaignPosts, setCampaignPosts] = useState<ISocialPostQueueItem[]>([]);
  const [campaignSequences, setCampaignSequences] = useState<IMarketingSequence[]>([]);
  const [campaignForms, setCampaignForms] = useState<IMarketingCaptureForm[]>([]);

  useEffect(() => {
    if (!selected) {
      setFunnel(null);
      setCampaignPosts([]);
      setCampaignSequences([]);
      setCampaignForms([]);
      return;
    }
    let cancelled = false;
    const campaignId = selected.campaign_id;
    Promise.all([
      getCampaignFunnel(campaignId),
      getSocialPostQueue({ campaign_id: campaignId }),
      listMarketingSequences(),
      listCaptureForms(),
    ])
      .then(([funnelResult, posts, sequences, forms]) => {
        if (cancelled) return;
        setFunnel(funnelResult);
        setCampaignPosts(posts);
        setCampaignSequences(sequences.filter((sequence) => sequence.campaign_id === campaignId));
        setCampaignForms(forms.filter((form) => form.campaign_id === campaignId));
      })
      .catch((err) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const columns: ColumnDefinition<IMarketingCampaign>[] = [
    {
      title: t('marketing.campaigns.columns.name', 'Name'),
      dataIndex: 'name',
      kind: 'name',
      render: (value: string) => (
        <span className="font-medium text-[rgb(var(--color-text-800))]">{value}</span>
      ),
    },
    {
      title: t('marketing.campaigns.columns.status', 'Status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 1,
      render: (value: IMarketingCampaign['status']) => <CampaignStatusBadge status={value} />,
    },
    {
      title: t('marketing.campaigns.columns.startDate', 'Start'),
      dataIndex: 'start_date',
      kind: 'date',
      keep: 2,
      render: (value: string | null) => formatDate(value),
    },
    {
      title: t('marketing.campaigns.columns.endDate', 'End'),
      dataIndex: 'end_date',
      kind: 'date',
      keep: 3,
      render: (value: string | null) => formatDate(value),
    },
    {
      title: t('marketing.campaigns.columns.actions', 'Actions'),
      dataIndex: 'campaign_id',
      kind: 'actions',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '190px',
      sortable: false,
      render: (_value: string, record: IMarketingCampaign) => (
        <div className="flex items-center gap-toolbar">
          <Button
            id={`marketing-campaigns-view-${record.campaign_id}`}
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setSelected(record)}
          >
            {t('marketing.campaigns.view', 'View')}
          </Button>
          <Button
            id={`marketing-campaigns-edit-${record.campaign_id}`}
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
        </div>
      ),
    },
  ];

  return (
    <ListPage>
      <ListPageHeading
        title={t('marketing.campaigns.title', 'Campaigns')}
        actions={
          <CreateButton
            id="marketing-campaigns-new"
            type="button"
            onClick={() => {
              setDialogFor(null);
              setDialogOpen(true);
            }}
            label={t('marketing.campaigns.new', 'New campaign')}
          />
        }
      />

      {items.length === 0 ? (
        <EmptyState
          icon={<Target className="h-6 w-6" />}
          title={t('marketing.campaigns.emptyTitle', 'No campaigns yet')}
          description={t(
            'marketing.campaigns.emptyBody',
            'Campaigns group posts, content, forms, and sequences so you can see the funnel in one place.'
          )}
          action={
            <CreateButton
              id="marketing-campaigns-empty-new"
              type="button"
              size="sm"
              onClick={() => {
                setDialogFor(null);
                setDialogOpen(true);
              }}
              label={t('marketing.campaigns.new', 'New campaign')}
            />
          }
        />
      ) : (
        <>
          <DataTable data={items} columns={columns} pagination={false} />
          {selected && (
            <div className="mt-block rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
              <div className="mb-head flex items-center gap-toolbar">
                <span className="text-sm font-semibold text-[rgb(var(--color-text-800))]">{selected.name}</span>
                <CampaignStatusBadge status={selected.status} />
                <Button
                  id="marketing-campaigns-close-detail"
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() => setSelected(null)}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
              {selected.goal && (
                <p className="mb-head text-sm text-[rgb(var(--color-text-500))]">{selected.goal}</p>
              )}
              {funnel ? (
                <FunnelStrip funnel={funnel} />
              ) : (
                <p className="text-sm text-[rgb(var(--color-text-400))]">
                  {t('marketing.campaigns.funnel.loading', 'Loading funnel…')}
                </p>
              )}

              {/* Campaign contents: posts, sequences, forms (N17). */}
              <div className="mt-block grid grid-cols-1 gap-block lg:grid-cols-3">
                <div className="rounded-md border border-[rgb(var(--color-border-100))] p-tile">
                  <div className="mb-label text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
                    {t('marketing.campaigns.detail.posts', 'Posts')}
                  </div>
                  {campaignPosts.length === 0 ? (
                    <p className="text-xs text-[rgb(var(--color-text-400))]">
                      {t('marketing.campaigns.detail.noPosts', 'No posts in this campaign.')}
                    </p>
                  ) : (
                    <ul className="space-y-label">
                      {campaignPosts.slice(0, 8).map((item) => (
                        <li key={item.target_id} className="flex items-center gap-toolbar text-sm">
                          <span className="min-w-0 truncate text-[rgb(var(--color-text-700))]">
                            {item.content_title}
                          </span>
                          <span className="text-xs text-[rgb(var(--color-text-400))]">{item.channel_name}</span>
                          <span className="ml-auto flex-shrink-0">
                            <PostTargetStatusBadge status={item.status} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="rounded-md border border-[rgb(var(--color-border-100))] p-tile">
                  <div className="mb-label text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
                    {t('marketing.campaigns.detail.sequences', 'Sequences')}
                  </div>
                  {campaignSequences.length === 0 ? (
                    <p className="text-xs text-[rgb(var(--color-text-400))]">
                      {t('marketing.campaigns.detail.noSequences', 'No sequences linked to this campaign.')}
                    </p>
                  ) : (
                    <ul className="space-y-label">
                      {campaignSequences.map((sequence) => (
                        <li key={sequence.sequence_id} className="flex items-center gap-toolbar text-sm">
                          <span className="min-w-0 truncate text-[rgb(var(--color-text-700))]">{sequence.name}</span>
                          <span className="ml-auto flex-shrink-0">
                            <SequenceStatusBadge status={sequence.status} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="rounded-md border border-[rgb(var(--color-border-100))] p-tile">
                  <div className="mb-label text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
                    {t('marketing.campaigns.detail.forms', 'Capture forms')}
                  </div>
                  {campaignForms.length === 0 ? (
                    <p className="text-xs text-[rgb(var(--color-text-400))]">
                      {t('marketing.campaigns.detail.noForms', 'No forms attributed to this campaign.')}
                    </p>
                  ) : (
                    <ul className="space-y-label">
                      {campaignForms.map((form) => (
                        <li key={form.form_id} className="flex items-center gap-toolbar text-sm">
                          <span className="min-w-0 truncate text-[rgb(var(--color-text-700))]">{form.name}</span>
                          <span className="ml-auto flex-shrink-0 text-xs text-[rgb(var(--color-text-400))]">
                            /{form.slug}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <CampaignDialog
        item={dialogFor}
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCompleted={() => router.refresh()}
      />
    </ListPage>
  );
}
