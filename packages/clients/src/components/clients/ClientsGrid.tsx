import type { SharedTagChoices, TagManagerPermissions } from '@alga-psa/tags/components';
import type { IClient } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import ClientGridCard from "./ClientGridCard";
import { CardColumns } from '@alga-psa/ui/components/CardColumns';
import Pagination from '@alga-psa/ui/components/Pagination';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ClientsGridProps {
    filteredClients: IClient[];
    selectedClients: string[];
    handleCheckboxChange: (clientId: string) => void;
    handleEditClient: (clientId: string) => void;
    handleDeleteClient: (client: IClient) => void;
    onQuickView?: (client: IClient) => void;
    currentPage: number;
    pageSize: number;
    totalCount: number;
    onPageChange: (page: number) => void;
    onPageSizeChange: (size: number) => void;
    clientTags?: Record<string, ITag[]>;
    tagChoices?: SharedTagChoices;
    tagPermissions?: TagManagerPermissions;
    onTagsChange?: (clientId: string, tags: ITag[]) => void;
    /** Loaded out of band; empty until the batch lands. */
    openTicketCounts?: Record<string, number>;
    /** From the list: opens a client with the way back to this list. */
    openRecord: (href: string) => void;
}

const ClientsGrid = ({ 
    filteredClients, 
    selectedClients, 
    handleCheckboxChange, 
    handleEditClient, 
    handleDeleteClient,
    onQuickView,
    currentPage,
    pageSize,
    totalCount,
    onPageChange,
    onPageSizeChange,
    clientTags = {},
    tagChoices,
    tagPermissions,
    onTagsChange,
    openTicketCounts = {},
    openRecord
}: ClientsGridProps) => {
    const { t } = useTranslation('msp/clients');
    
    const itemsPerPageOptions = [
        { value: '12', label: t('clientsGrid.itemsPerPage12', { defaultValue: '12 cards/page' }) },
        { value: '24', label: t('clientsGrid.itemsPerPage24', { defaultValue: '24 cards/page' }) },
        { value: '36', label: t('clientsGrid.itemsPerPage36', { defaultValue: '36 cards/page' }) },
        { value: '48', label: t('clientsGrid.itemsPerPage48', { defaultValue: '48 cards/page' }) }
    ];

    return (
        <div className="flex flex-col gap-block">
            <CardColumns>
                {filteredClients.map((client): React.JSX.Element => (
                    <div key={client.client_id} className="relative">
                        <ClientGridCard
                            client={client}
                            selectedClients={selectedClients}
                            handleCheckboxChange={handleCheckboxChange}
                            handleEditClient={handleEditClient}
                            handleDeleteClient={handleDeleteClient}
                            onQuickView={onQuickView}
                            tags={clientTags[client.client_id] || []}
                            tagChoices={tagChoices}
                            tagPermissions={tagPermissions}
                            onTagsChange={onTagsChange}
                            openTicketCount={openTicketCounts[client.client_id]}
                            openRecord={openRecord}
                        />
                    </div>
                ))}
            </CardColumns>

            <Pagination
                id="clients-pagination"
                totalItems={totalCount}
                itemsPerPage={pageSize}
                currentPage={currentPage}
                onPageChange={onPageChange}
                onItemsPerPageChange={onPageSizeChange}
                variant="clients"
                itemLabel={t('clientsGrid.itemLabel', { defaultValue: 'clients' })}
                itemsPerPageOptions={itemsPerPageOptions}
            />
        </div>
    );
};

export default ClientsGrid;
