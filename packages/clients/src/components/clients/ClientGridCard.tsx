import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { ReflectedDropdownMenu } from "@alga-psa/ui/components/ReflectedDropdownMenu";
import { MoreVertical, Pencil, Trash2, ExternalLink, Mail, Phone, MapPin, Globe, UserCircle2, Ticket } from 'lucide-react';
import { MouseEvent } from 'react';
import type { IClient, IClientWithLocation } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import ClientAvatar from '@alga-psa/ui/components/ClientAvatar';
import { TagManager, type SharedTagChoices, type TagManagerPermissions } from '@alga-psa/tags/components';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ClientGridCardProps {
    client: IClientWithLocation;
    selectedClients: string[];
    handleCheckboxChange: (clientId: string) => void;
    handleEditClient: (clientId: string) => void;
    handleDeleteClient: (client: IClient) => void;
    onQuickView?: (client: IClient) => void;
    tags?: ITag[];
    tagChoices?: SharedTagChoices;
    tagPermissions?: TagManagerPermissions;
    onTagsChange?: (clientId: string, tags: ITag[]) => void;
    /** Out-of-band count; undefined while the batch is still in flight. */
    openTicketCount?: number;
}

/** One icon + value line. Rendered only when there is a value to show. */
const MetaRow = ({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) => (
    <div className="flex items-center gap-2 min-w-0 text-sm text-[rgb(var(--color-text-600))]">
        <span className="flex-shrink-0 text-[rgb(var(--color-text-400))]">{icon}</span>
        <span className="truncate">{children}</span>
    </div>
);

const ClientGridCard = ({
    client,
    selectedClients,
    handleCheckboxChange,
    handleEditClient,
    handleDeleteClient,
    onQuickView,
    tags = [],
    tagChoices,
    tagPermissions,
    onTagsChange,
    openTicketCount
}: ClientGridCardProps) => {
    const router = useRouter();
    const { t } = useTranslation('msp/clients');
    const isDefault = (client as any).is_default;

    const handleCardClick = () => {
        router.push(`/msp/clients/${client.client_id}`);
    };

    const stopPropagation = (e: MouseEvent) => {
        e.stopPropagation();
    };

    // Every field on this card is conditional. Production fill rates are low
    // enough (phone 55%, url 34%, account manager 11%) that rendering "N/A"
    // placeholders turned a sparse client into a wall of nothing. client_type is
    // not shown at all: it is 'company' on 98% of records, so the row carried no
    // information. Absent rows are the signal now — a short card is a thin record.
    const email = (client as any).location_email as string | undefined;
    const phone = client.location_phone;
    const address = (client as any).address_line1
        ? [(client as any).address_line1, (client as any).city, (client as any).state_province]
            .filter(Boolean).join(', ')
        : null;
    const url = client.url && client.url.trim() !== '' ? client.url : null;
    const accountManager = client.account_manager_full_name;
    const lifecycle = client.lifecycle_status;

    const hasMeta = Boolean(email || phone || address || url);

    // Without tags the plus sign stands at the end of the card's last line instead of on a row of its
    // own, so that line leaves it room.
    const hasTags = tags.length > 0;
    const lastLineClass = onTagsChange && !hasTags ? 'pr-6' : '';

    return (
        <div
            className="group relative flex flex-col rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card cursor-pointer card-elevated card-elevated-hover transition-colors hover:border-[rgb(var(--color-primary-500)/0.5)] hover:bg-[rgb(var(--color-primary-500)/0.03)]"
            onClick={handleCardClick}
            data-testid={`client-card-${client.client_id}`}
        >
            {/* Header: selection, identity, actions */}
            <div className="flex items-center gap-2">
                <div onClick={stopPropagation} className="flex-shrink-0">
                    <Checkbox
                        id={`client-checkbox-${client.client_id}`}
                        checked={selectedClients.includes(client.client_id)}
                        onChange={() => handleCheckboxChange(client.client_id)}
                        aria-label={t('clientGridCard.selectClient', {
                            defaultValue: 'Select client {{name}}',
                            name: client.client_name
                        })}
                        data-testid={`client-checkbox-${client.client_id}`}
                    />
                </div>

                <div className="flex flex-shrink-0">
                    <ClientAvatar
                        clientId={client.client_id}
                        clientName={client.client_name}
                        logoUrl={client.logoUrl ?? null}
                        size="sm"
                    />
                </div>

                <div className="flex-1 min-w-0">
                    {/* Not a link: the whole card already navigates here, so a blue
                        anchor inside it was a second affordance for one action. */}
                    <h2
                        className="text-[15px] font-semibold text-[rgb(var(--color-text-900))] truncate"
                        title={client.client_name}
                    >
                        {client.client_name}
                    </h2>

                    {/* Badges are exception-only. In production 'active' covers
                        99.8% of clients and tax exemption 0.2%, so a permanent slot
                        for either would be noise on nearly every card. */}
                    <div className="flex flex-wrap items-center gap-1 mt-1 empty:hidden">
                        {isDefault && (
                            <span className="chip-primary inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                                {t('clientGridCard.default', { defaultValue: 'Default' })}
                            </span>
                        )}
                        {lifecycle && lifecycle !== 'active' && (
                            <span className="chip-neutral inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                                {t(`clientGridCard.lifecycle.${lifecycle}`, { defaultValue: lifecycle })}
                            </span>
                        )}
                        {client.is_tax_exempt && (
                            <Tooltip content={t('clientGridCard.taxExemptTooltip', { defaultValue: 'This client is tax exempt - no taxes will be applied to their invoices' })}>
                                <span className="chip-accent inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                                    {t('clientGridCard.taxExempt', { defaultValue: 'Tax exempt' })}
                                </span>
                            </Tooltip>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                    {openTicketCount ? (
                        <span className="chip-primary inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold">
                            <Ticket className="h-3 w-3" />
                            {t('clientGridCard.openTickets', {
                                defaultValue: '{{count}} open',
                                count: openTicketCount
                            })}
                        </span>
                    ) : null}
                    <div onClick={stopPropagation} className="flex">
                    <ReflectedDropdownMenu
                        id={`client-actions-${client.client_id}`}
                        triggerLabel={t('clientGridCard.clientActions', { defaultValue: 'Client actions' })}
                        trigger={
                            <Button
                                id={`client-actions-trigger-${client.client_id}`}
                                variant="ghost"
                                size="sm"
                                className="h-6 w-6 p-0 text-[rgb(var(--color-text-500))]"
                                onClick={(e) => e.stopPropagation()}
                            >
                                <MoreVertical className="h-4 w-4" />
                                <span className="sr-only">{t('clientGridCard.clientActions', { defaultValue: 'Client actions' })}</span>
                            </Button>
                        }
                        items={[
                            ...(onQuickView ? [{
                                id: 'quick-view',
                                text: t('clientGridCard.quickView', { defaultValue: 'Quick view' }),
                                icon: <ExternalLink size={14} />,
                                variant: 'default' as const,
                                onSelect: () => onQuickView(client)
                            }] : []),
                            {
                                id: 'edit',
                                text: t('common.actions.edit', { defaultValue: 'Edit' }),
                                icon: <Pencil size={14} />,
                                variant: 'default',
                                onSelect: () => handleEditClient(client.client_id)
                            },
                            ...(!isDefault ? [{
                                id: 'delete',
                                text: t('common.actions.delete', { defaultValue: 'Delete' }),
                                icon: <Trash2 size={14} />,
                                variant: 'destructive' as const,
                                onSelect: () => handleDeleteClient(client)
                            }] : [])
                        ]}
                        contentProps={{
                            align: "end",
                            sideOffset: 5,
                            className: "min-w-[120px]",
                            onClick: (e) => e.stopPropagation()
                        }}
                    />
                    </div>
                </div>
            </div>

            {/* Contact block. Email leads: at 71% it is the best-filled field on
                the record, and it was missing from this card entirely. */}
            {!hasMeta && (
                <p className="mt-card-head text-sm text-[rgb(var(--color-text-400))]">
                    {t('clientGridCard.noContactDetails', { defaultValue: 'No contact details' })}
                </p>
            )}
            {hasMeta && (
                <div className={`mt-card-head flex flex-col gap-fact ${accountManager ? '' : lastLineClass}`}>
                    {email && (
                        <MetaRow icon={<Mail className="h-3.5 w-3.5" />}>
                            <a
                                href={`mailto:${email}`}
                                onClick={stopPropagation}
                                className="hover:underline"
                                data-testid={`client-email-link-${client.client_id}`}
                            >
                                {email}
                            </a>
                        </MetaRow>
                    )}
                    {phone && <MetaRow icon={<Phone className="h-3.5 w-3.5" />}><PhoneText value={phone} extension={client.location_phone_extension} defaultCountry={client.location_country_code} /></MetaRow>}
                    {address && <MetaRow icon={<MapPin className="h-3.5 w-3.5" />}>{address}</MetaRow>}
                    {url && (
                        <MetaRow icon={<Globe className="h-3.5 w-3.5" />}>
                            <a
                                href={url.startsWith('http') ? url : `https://${url}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={stopPropagation}
                                className="text-[rgb(var(--color-primary-600))] dark:text-[rgb(var(--color-primary-300))] hover:underline"
                                data-testid={`client-url-link-${client.client_id}`}
                            >
                                {url}
                            </a>
                        </MetaRow>
                    )}
                </div>
            )}

            {accountManager && (
                <div className={`mt-card-head flex items-center gap-1.5 min-w-0 text-xs text-[rgb(var(--color-text-500))] ${lastLineClass}`}>
                    <UserCircle2 className="h-3.5 w-3.5 flex-shrink-0 text-[rgb(var(--color-text-400))]" />
                    <span className="truncate">{accountManager}</span>
                </div>
            )}

            {onTagsChange && (
                <div
                    className={hasTags
                        ? 'mt-line pt-line border-t border-[rgb(var(--color-border-200))] dark:border-[rgb(var(--color-border-300))]'
                        : 'absolute right-card-x bottom-[calc(var(--ui-space-card-y)+2px)] leading-4'}
                    onClick={stopPropagation}
                >
                    <TagManager
                        entityId={client.client_id}
                        entityType="client"
                        sharedChoices={tagChoices}
                        permissions={tagPermissions}
                        initialTags={tags}
                        onTagsChange={(updatedTags) => onTagsChange(client.client_id, updatedTags)}
                    />
                </div>
            )}
        </div>
    );
};

export default ClientGridCard;
