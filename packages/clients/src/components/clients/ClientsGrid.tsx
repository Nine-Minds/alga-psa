import type { SharedTagChoices, TagManagerPermissions } from '@alga-psa/tags/components';
import type { IClient } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import ClientGridCard from "./ClientGridCard";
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
}

type ItemsPerPage = 9 | 18 | 27 | 36;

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
    openTicketCounts = {}
}: ClientsGridProps) => {
    const { t } = useTranslation('msp/clients');
    
    const itemsPerPageOptions = [
        { value: '9', label: t('clientsGrid.itemsPerPage9', { defaultValue: '9 cards/page' }) },
        { value: '18', label: t('clientsGrid.itemsPerPage18', { defaultValue: '18 cards/page' }) },
        { value: '27', label: t('clientsGrid.itemsPerPage27', { defaultValue: '27 cards/page' }) },
        { value: '36', label: t('clientsGrid.itemsPerPage36', { defaultValue: '36 cards/page' }) }
    ];

    return (
        <div className="flex flex-col gap-block">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-block items-start">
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
                        />
                    </div>
                ))}
            </div>

            <Pagination
                id="clients-pagination"
                totalItems={totalCount}
                itemsPerPage={pageSize as ItemsPerPage}
                currentPage={currentPage}
                onPageChange={onPageChange}
                onItemsPerPageChange={onPageSizeChange}
                variant="clients"
                className="py-head"
                itemLabel={t('clientsGrid.itemLabel', { defaultValue: 'clients' })}
                itemsPerPageOptions={itemsPerPageOptions}
            />
        </div>
    );
};

export default ClientsGrid;
