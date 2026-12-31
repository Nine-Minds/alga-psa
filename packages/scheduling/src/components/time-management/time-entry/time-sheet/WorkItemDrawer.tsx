'use client'

import React from 'react';
import { IExtendedWorkItem, IInteraction, IScheduleEntry } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getWorkItemById } from '@alga-psa/scheduling/actions';
import { getCurrentUser, getAllUsersBasic } from '@alga-psa/user-composition/actions';
import { toast } from 'react-hot-toast';
import {
    getErrorMessage,
    handleError,
    isActionMessageError,
    isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import EntryPopup from '../../../schedule/EntryPopup';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useSchedulingCrossFeature } from '../../../../context/SchedulingCrossFeatureContext';
import { DrawerHeader } from '@alga-psa/ui/components/Drawer';

interface WorkItemDrawerProps {
    workItem: IExtendedWorkItem;
    onClose: () => void;
    onTaskUpdate: (updated: unknown) => Promise<void>;
    onScheduleUpdate: (updated: ScheduleUpdateData) => Promise<void>;
}

type ScheduleUpdateData = Omit<IScheduleEntry, 'tenant'> & { updateType?: string };

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
    return isActionMessageError(value) || isActionPermissionError(value);
}

function LoadingState(): React.JSX.Element {
    return (
        <div className="flex items-center justify-center h-full">
            <Spinner size="sm" />
        </div>
    );
}

function EmptyState({ message }: { message: string }): React.JSX.Element {
    return (
        <div className="min-w-auto h-full bg-white">
            <p className="text-gray-500">{message}</p>
        </div>
    );
}

function ErrorState({
    title,
    description
}: {
    title: string;
    description: string;
}): React.JSX.Element {
    return (
        <div className="min-w-auto h-full bg-white">
            <div className="flex flex-col items-center justify-center h-full text-red-500">
                <div className="text-lg mb-fact">{title}</div>
                <div className="text-sm">{description}</div>
            </div>
        </div>
    );
}

function InteractionDrawerContent({ workItemId }: { workItemId: string }) {
    const { t } = useTranslation('msp/time-entry');
    const { getInteractionById, renderInteractionDetails } = useSchedulingCrossFeature();
    const [interaction, setInteraction] = React.useState<IInteraction | null>(null);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
        let isMounted = true;

        const fetchInteraction = async () => {
            try {
                const interactionData = await getInteractionById(workItemId);
                if (isMounted) {
                    setInteraction(interactionData);
                }
            } catch (error) {
                handleError(error, t('workItemDrawer.errors.failedInteraction', {
                    defaultValue: 'Failed to load interaction details'
                }));
            } finally {
                if (isMounted) {
                    setLoading(false);
                }
            }
        };

        fetchInteraction();
        return () => {
            isMounted = false;
        };
    }, [workItemId, getInteractionById]);

    if (loading) {
        return <LoadingState />;
    }

    if (!interaction) {
        return <EmptyState message={t('workItemDrawer.errors.interactionNotFound', { defaultValue: 'Interaction not found' })} />;
    }

    return <>{renderInteractionDetails({ interaction, isInDrawer: true })}</>;
}

export function WorkItemDrawer({
    workItem,
    onClose,
    onTaskUpdate,
    onScheduleUpdate
}: WorkItemDrawerProps): React.JSX.Element {
    const { t } = useTranslation('msp/time-entry');
    const {
        getConsolidatedTicketData,
        getTaskById,
        getProjectPhase,
        getProjectMetadata,
        getProjectTreeData,
        renderTicketDetails,
        renderTaskEdit,
    } = useSchedulingCrossFeature();

    const [content, setContent] = React.useState<React.JSX.Element | null>(null);
    const [isLoading, setIsLoading] = React.useState(true);

    const loadContent = React.useCallback(async () => {
        try {
            switch (workItem.type) {
                case 'ticket': {
                    const [currentUser, ticketData] = await Promise.all([
                        getCurrentUser(),
                        getConsolidatedTicketData(workItem.work_item_id)
                    ]);

                    if (!currentUser) {
                        toast.error(t('workItemDrawer.errors.noUserSession', { defaultValue: 'No user session found' }));
                        return null;
                    }

                    if (!ticketData) {
                        toast.error(t('workItemDrawer.errors.failedTicket', { defaultValue: 'Failed to load ticket' }));
                        return null;
                    }

                    return (
                        <div className="min-w-auto h-full bg-white">
                            {renderTicketDetails({
                                isInDrawer: true,
                                consolidatedData: ticketData,
                                currentUser,
                            })}
                        </div>
                    );
                }

                case 'project_task': {
                    const taskData = await getTaskById(workItem.work_item_id);
                    if (isReturnedActionError(taskData)) {
                        toast.error(getErrorMessage(taskData));
                        return null;
                    }
                    if (!taskData) {
                        toast.error(t('workItemDrawer.errors.failedTask', { defaultValue: 'Failed to load task' }));
                        return null;
                    }

                    const phase = await getProjectPhase(taskData.phase_id);
                    if (!phase) {
                        toast.error(t('workItemDrawer.errors.failedTaskPhase', { defaultValue: 'Failed to load task phase' }));
                        return null;
                    }

                    const [projectMetadata, projectTreeData] = await Promise.all([
                        getProjectMetadata(phase.project_id),
                        getProjectTreeData(phase.project_id)
                    ]);

                    if (isReturnedActionError(projectMetadata)) {
                        toast.error(getErrorMessage(projectMetadata));
                        return null;
                    }

                    if (!projectMetadata || !('phases' in projectMetadata) || !('users' in projectMetadata)) {
                        toast.error(t('workItemDrawer.errors.failedTaskProjectMetadata', {
                            defaultValue: 'Failed to load task project metadata'
                        }));
                        return null;
                    }

                    return (
                        <div className="min-w-auto h-full bg-white">
                            {renderTaskEdit({
                                task: taskData,
                                phase,
                                phases: projectMetadata.phases,
                                users: projectMetadata.users,
                                inDrawer: true,
                                onClose,
                                onTaskUpdated: onTaskUpdate,
                                projectTreeData: Array.isArray(projectTreeData) ? projectTreeData : [],
                            })}
                        </div>
                    );
                }

                case 'ad_hoc': {
                    const [currentUser, users, adHocData] = await Promise.all([
                        getCurrentUser(),
                        getAllUsersBasic(),
                        getWorkItemById(workItem.work_item_id, 'ad_hoc')
                    ]);

                    if (!currentUser) {
                        toast.error(t('workItemDrawer.errors.noUserSession', { defaultValue: 'No user session found' }));
                        return null;
                    }

                    if (isReturnedActionError(adHocData)) {
                        toast.error(getErrorMessage(adHocData));
                        return null;
                    }

                    if (!adHocData) {
                        toast.error(t('workItemDrawer.errors.failedAdHoc', { defaultValue: 'Failed to load ad-hoc entry data' }));
                        return null;
                    }

                    return (
                        <div className="min-w-auto h-full bg-white">
                            <EntryPopup
                                canAssignMultipleAgents={false}
                                users={users || []}
                                currentUserId={currentUser.user_id}
                                event={{
                                    entry_id: adHocData.work_item_id,
                                    work_item_id: adHocData.work_item_id,
                                    work_item_type: adHocData.type,
                                    title: adHocData.name,
                                    notes: adHocData.description,
                                    scheduled_start: new Date(adHocData.scheduled_start || new Date()),
                                    scheduled_end: new Date(adHocData.scheduled_end || new Date()),
                                    status: 'SCHEDULED',
                                    // The entry's real assignees, not the viewer: workItem
                                    // carries no `users` on the time-sheet path, so the old
                                    // fallback silently reassigned the entry on save.
                                    assigned_user_ids: adHocData.assigned_user_ids?.length
                                        ? adHocData.assigned_user_ids
                                        : [currentUser.user_id],
                                    created_at: new Date(),
                                    updated_at: new Date()
                                }}
                                onClose={onClose}
                                onSave={onScheduleUpdate}
                                isInDrawer={true}
                                canModifySchedule={true}
                                focusedTechnicianId={currentUser.user_id}
                                canAssignOthers={false}
                            />
                        </div>
                    );
                }

                case 'opportunity_step': {
                    const stepData = await getWorkItemById(workItem.work_item_id, 'opportunity_step');
                    if (isReturnedActionError(stepData)) {
                        toast.error(getErrorMessage(stepData));
                        return null;
                    }
                    if (!stepData) {
                        toast.error(t('workItemDrawer.errors.failedOpportunityStep', { defaultValue: 'Failed to load deal step data' }));
                        return null;
                    }

                    const opportunityUrl = (stepData as { url?: string }).url
                        ?? (stepData.entity_id ? `/msp/opportunities/${stepData.entity_id}` : null);

                    return (
                        <div className="min-w-auto h-full bg-white">
                            <DrawerHeader title={stepData.name} />
                            <div className="space-y-block text-sm">
                                {stepData.description && (
                                    <div>
                                        <div className="font-semibold text-gray-700">
                                            {t('workItemDrawer.opportunityStep.opportunity', { defaultValue: 'Opportunity' })}
                                        </div>
                                        <div>{stepData.description}</div>
                                    </div>
                                )}
                                {stepData.client_name && (
                                    <div>
                                        <div className="font-semibold text-gray-700">
                                            {t('workItemDrawer.opportunityStep.client', { defaultValue: 'Client' })}
                                        </div>
                                        <div>{stepData.client_name}</div>
                                    </div>
                                )}
                                {stepData.assigned_to_name && (
                                    <div>
                                        <div className="font-semibold text-gray-700">
                                            {t('workItemDrawer.opportunityStep.assignedTo', { defaultValue: 'Assigned to' })}
                                        </div>
                                        <div>{stepData.assigned_to_name}</div>
                                    </div>
                                )}
                            </div>
                            {opportunityUrl && (
                                <a
                                    href={opportunityUrl}
                                    className="inline-block mt-block text-[rgb(var(--color-primary-600))] hover:underline"
                                >
                                    {t('workItemDrawer.opportunityStep.openOpportunity', { defaultValue: 'Open opportunity' })}
                                </a>
                            )}
                        </div>
                    );
                }

                case 'interaction':
                    return (
                        <div className="min-w-auto h-full bg-white">
                            <InteractionDrawerContent workItemId={workItem.work_item_id} />
                        </div>
                    );

                default:
                    return (
                        <div className="min-w-auto h-full bg-white">
                            <div>{t('workItemDrawer.errors.unsupportedType', { defaultValue: 'Unsupported work item type' })}</div>
                        </div>
                    );
            }
        } catch (error) {
            console.error('Error loading content:', error);
            return (
                <ErrorState
                    title={t('workItemDrawer.errors.genericTitle', { defaultValue: 'Error loading content' })}
                    description={t('workItemDrawer.errors.genericDescription', { defaultValue: 'Please try again' })}
                />
            );
        }
    }, [
        workItem, onClose, onTaskUpdate, onScheduleUpdate,
        getConsolidatedTicketData, getTaskById, getProjectPhase,
        getProjectMetadata, getProjectTreeData, renderTicketDetails, renderTaskEdit, t
    ]);

    React.useEffect(() => {
        let isMounted = true;

        const init = async () => {
            setIsLoading(true);
            const loadedContent = await loadContent();
            if (isMounted) {
                setContent(loadedContent);
                setIsLoading(false);
            }
        };

        init();
        return () => {
            isMounted = false;
        };
    }, [loadContent]);

    return (
        <div className="min-w-auto h-full bg-white">
            {isLoading ? <LoadingState /> : content}
        </div>
    );
}
