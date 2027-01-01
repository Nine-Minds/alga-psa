'use client';

import React, { useState, useEffect } from 'react';
import type { Asset, IBoard, IPriority, IStatus } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { getAllPriorities } from '@alga-psa/reference-data/actions';
import { getTicketStatuses } from '@alga-psa/reference-data/actions';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { getAssetTicketContactOptions } from '../actions/assetGroupActions';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import {
    handleError,
    isActionMessageError,
    isActionPermissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
// The one client-side board/priority rule. Taken from shared, not from @alga-psa/tickets: tickets
// depends on this package through inventory, so importing it here would close a build cycle.
import { filterPrioritiesForBoard } from '@alga-psa/shared/lib/tickets/boardPriorityOptions';

interface CreateTicketFromAssetButtonProps {
    asset: Asset;
    defaultBoardId?: string;
    variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
    size?: 'default' | 'sm' | 'lg' | 'icon';
}

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
    isActionMessageError(value) || isActionPermissionError(value);

export default function CreateTicketFromAssetButton({ asset, defaultBoardId, variant = 'default', size = 'sm' }: CreateTicketFromAssetButtonProps) {
    const { t } = useTranslation('msp/assets');
    const { createTicketFromAsset, getAllBoards } = useAssetCrossFeature();
    const [contactOptions, setContactOptions] = useState<{
        options: Array<{ contact_name_id: string; contact_name: string | null }>;
        preselect: string | null;
    }>({ options: [], preselect: null });
    const [contact, setContact] = useState('');
    const [isDialogOpen, setIsDialogOpen] = useState(false);
    const [title, setTitle] = useState(() => t('createTicketFromAssetButton.defaultTitle', {
        defaultValue: 'Issue with {{name}}',
        name: asset.name
    }));
    const [description, setDescription] = useState('');
    const [priority, setPriority] = useState('');
    const [status, setStatus] = useState('');
    const [board, setBoard] = useState(defaultBoardId || '');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [priorities, setPriorities] = useState<IPriority[]>([]);
    const [statuses, setStatuses] = useState<IStatus[]>([]);
    const [boards, setBoards] = useState<IBoard[]>([]);
    const [isLoadingPriorities, setIsLoadingPriorities] = useState(false);
    const [isLoadingStatuses, setIsLoadingStatuses] = useState(false);
    const [isLoadingBoards, setIsLoadingBoards] = useState(false);
    const router = useRouter();

    // Load priorities and boards when dialog opens.
    // FR-E8: who this asset's ticket can be filed for.
    useEffect(() => {
        if (!isDialogOpen) return;
        let mounted = true;
        void (async () => {
            const result = await getAssetTicketContactOptions(asset.asset_id);
            if (!mounted || !result || !('options' in result)) return;
            setContactOptions(result);
            // Preselected when the asset names exactly one person; otherwise the
            // operator picks from the workspace's users.
            setContact((current) => current || result.preselect || '');
        })();
        return () => { mounted = false; };
    }, [isDialogOpen, asset.asset_id]);

    useEffect(() => {
        if (isDialogOpen) {
            if (priorities.length === 0) {
                setIsLoadingPriorities(true);
                getAllPriorities('ticket')
                    .then((fetchedPriorities) => {
                        setPriorities(fetchedPriorities);
                    })
                    .catch((error) => {
                        handleError(error, t('createTicketFromAssetButton.errors.loadPriorities', {
                            defaultValue: 'Failed to load priorities'
                        }));
                    })
                    .finally(() => {
                        setIsLoadingPriorities(false);
                    });
            }

            if (boards.length === 0) {
                setIsLoadingBoards(true);
                getAllBoards(false) // false = only active boards
                    .then((fetchedBoards) => {
                        setBoards(fetchedBoards);
                        // If defaultBoardId is set and valid, use it; otherwise select default board
                        if (!board) {
                            if (defaultBoardId && fetchedBoards.some(b => b.board_id === defaultBoardId)) {
                                setBoard(defaultBoardId);
                            } else {
                                const defaultBoard = fetchedBoards.find(b => b.is_default);
                                if (defaultBoard && defaultBoard.board_id) {
                                    setBoard(defaultBoard.board_id);
                                } else if (fetchedBoards.length > 0 && fetchedBoards[0].board_id) {
                                    setBoard(fetchedBoards[0].board_id);
                                }
                            }
                        }
                    })
                    .catch((error) => {
                        handleError(error, t('createTicketFromAssetButton.errors.loadBoards', {
                            defaultValue: 'Failed to load boards'
                        }));
                    })
                    .finally(() => {
                        setIsLoadingBoards(false);
                    });
            }
        }
    }, [isDialogOpen, priorities.length, boards.length, board, defaultBoardId, getAllBoards, t]);

    useEffect(() => {
        if (!isDialogOpen) {
            return;
        }

        if (!board) {
            setStatuses([]);
            setStatus('');
            setIsLoadingStatuses(false);
            return;
        }

        let cancelled = false;
        setIsLoadingStatuses(true);

        getTicketStatuses(board)
            .then((fetchedStatuses: IStatus[]) => {
                if (cancelled) {
                    return;
                }

                setStatuses(fetchedStatuses);
                setStatus((currentStatus) => {
                    if (currentStatus && fetchedStatuses.some((entry: IStatus) => entry.status_id === currentStatus)) {
                        return currentStatus;
                    }

                    const defaultStatus = fetchedStatuses.find((entry: IStatus) => entry.is_default);
                    return defaultStatus?.status_id ?? fetchedStatuses[0]?.status_id ?? '';
                });
            })
            .catch((error) => {
                if (!cancelled) {
                    setStatuses([]);
                    setStatus('');
                    handleError(error, t('createTicketFromAssetButton.errors.loadStatuses', {
                        defaultValue: 'Failed to load statuses'
                    }));
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setIsLoadingStatuses(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [isDialogOpen, board, t]);

    // R3/F097: the dialog offers the priorities of the selected board's family, so it never
    // suggests a value the create then refuses.
    const priorityOptions: SelectOption[] = filterPrioritiesForBoard(
        priorities,
        boards.find((candidate) => candidate.board_id === board)?.priority_type,
    ).map((p) => ({
        value: p.priority_id,
        label: p.priority_name
    }));

    const statusOptions: SelectOption[] = statuses.map((s) => ({
        value: s.status_id,
        label: s.name
    }));

    // FR-E8: who the ticket is for. A shared workspace's users all qualify, so
    // the dialog offers them rather than silently filing for nobody.
    const contactSelectOptions: SelectOption[] = contactOptions.options.map((option) => ({
        value: option.contact_name_id,
        label: option.contact_name
            ?? t('createTicketFromAssetButton.fields.unnamedContact', { defaultValue: 'Unnamed contact' }),
    }));

    const boardOptions: SelectOption[] = boards
        .filter((b): b is IBoard & { board_id: string; board_name: string } => Boolean(b.board_id && b.board_name))
        .map((b) => ({
            value: b.board_id,
            label: b.board_name
        }));

    const handleBoardChange = (nextBoardId: string) => {
        setBoard(nextBoardId);
        setStatus('');
    };

    const handleSubmit = async () => {
        if (!title.trim() || !priority || !status || !board) {
            toast.error(t('createTicketFromAssetButton.errors.requiredFields', {
                defaultValue: 'Please fill in title, board, status, and priority'
            }));
            return;
        }

        setIsSubmitting(true);

        try {
            const ticket = await createTicketFromAsset({
                title,
                description,
                priority_id: priority,
                status_id: status,
                board_id: board,
                asset_id: asset.asset_id,
                client_id: asset.client_id,
                // FR-E8: the person chosen from the asset's people — its
                // assignee, or one of its shared workspace's users.
                contact_name_id: contact || contactOptions.preselect || undefined,
            });
            if (isReturnedActionError(ticket)) {
                handleError(ticket, t('createTicketFromAssetButton.errors.createFailed', {
                    defaultValue: 'Failed to create ticket'
                }));
                return;
            }

            toast.success(t('createTicketFromAssetButton.success.created', {
                defaultValue: 'Ticket created successfully'
            }));
            setIsDialogOpen(false);
            
            // Navigate to the new ticket
            router.push(`/msp/tickets/${ticket.ticket_id}`);
        } catch (error) {
            handleError(error, t('createTicketFromAssetButton.errors.createFailed', {
                defaultValue: 'Failed to create ticket'
            }));
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <>
            <CreateButton
                {...withDataAutomationId({ id: 'create-ticket-button' })}
                onClick={() => setIsDialogOpen(true)}
                variant={variant}
                size={size}
                label={t('createTicketFromAssetButton.actions.open', { defaultValue: 'Add ticket' })}
            />

            <Dialog
                {...withDataAutomationId({ id: 'create-ticket-dialog' })}
                isOpen={isDialogOpen}
                onClose={() => setIsDialogOpen(false)}
                title={t('createTicketFromAssetButton.title', { defaultValue: 'Create ticket from asset' })}
                footer={(
                    <div {...withDataAutomationId({ id: 'ticket-form-actions' })} className="flex justify-end space-x-toolbar">
                        <Button
                            {...withDataAutomationId({ id: 'cancel-ticket-button' })}
                            variant="outline"
                            onClick={() => setIsDialogOpen(false)}
                            disabled={isSubmitting}
                        >
                            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                        </Button>
                        <Button
                            {...withDataAutomationId({ id: 'submit-ticket-button' })}
                            onClick={handleSubmit}
                            disabled={isSubmitting}
                        >
                            {isSubmitting
                                ? t('createTicketFromAssetButton.actions.creating', { defaultValue: 'Creating...' })
                                : t('createTicketFromAssetButton.actions.create', { defaultValue: 'Create ticket' })}
                        </Button>
                    </div>
                )}
            >
                <div {...withDataAutomationId({ id: 'create-ticket-form' })} className="space-y-field">
                    <Input
                        {...withDataAutomationId({ id: 'ticket-title-input' })}
                        label={t('createTicketFromAssetButton.fields.title', { defaultValue: 'Title' })}
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder={t('createTicketFromAssetButton.placeholders.title', {
                            defaultValue: 'Enter ticket title'
                        })}
                    />

                    <TextArea
                        {...withDataAutomationId({ id: 'ticket-description-input' })}
                        label={t('createTicketFromAssetButton.fields.description', { defaultValue: 'Description' })}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={t('createTicketFromAssetButton.placeholders.description', {
                            defaultValue: 'Describe the issue...'
                        })}
                        rows={4}
                    />

                    {contactSelectOptions.length > 0 ? (
                        <CustomSelect
                            {...withDataAutomationId({ id: 'ticket-contact-select' })}
                            label={t('createTicketFromAssetButton.fields.contact', { defaultValue: 'Contact' })}
                            options={contactSelectOptions}
                            value={contact}
                            onValueChange={setContact}
                            placeholder={t('createTicketFromAssetButton.placeholders.selectContact', {
                                defaultValue: 'Select contact...'
                            })}
                        />
                    ) : null}

                    <CustomSelect
                        {...withDataAutomationId({ id: 'ticket-board-select' })}
                        label={t('createTicketFromAssetButton.fields.board', { defaultValue: 'Board' })}
                        options={boardOptions}
                        value={board}
                        onValueChange={handleBoardChange}
                        placeholder={isLoadingBoards
                            ? t('createTicketFromAssetButton.placeholders.loadingBoards', { defaultValue: 'Loading boards...' })
                            : t('createTicketFromAssetButton.placeholders.selectBoard', { defaultValue: 'Select board...' })}
                        disabled={isLoadingBoards}
                    />

                    <CustomSelect
                        {...withDataAutomationId({ id: 'ticket-status-select' })}
                        label={t('createTicketFromAssetButton.fields.status', { defaultValue: 'Status' })}
                        options={statusOptions}
                        value={status}
                        onValueChange={setStatus}
                        placeholder={!board
                            ? t('createTicketFromAssetButton.placeholders.selectBoardFirst', { defaultValue: 'Select board first...' })
                            : isLoadingStatuses
                                ? t('createTicketFromAssetButton.placeholders.loadingStatuses', { defaultValue: 'Loading statuses...' })
                                : t('createTicketFromAssetButton.placeholders.selectStatus', { defaultValue: 'Select status...' })}
                        disabled={isLoadingStatuses || !board}
                    />

                    <CustomSelect
                        {...withDataAutomationId({ id: 'ticket-priority-select' })}
                        label={t('createTicketFromAssetButton.fields.priority', { defaultValue: 'Priority' })}
                        options={priorityOptions}
                        value={priority}
                        onValueChange={setPriority}
                        placeholder={isLoadingPriorities
                            ? t('createTicketFromAssetButton.placeholders.loadingPriorities', { defaultValue: 'Loading priorities...' })
                            : t('createTicketFromAssetButton.placeholders.selectPriority', { defaultValue: 'Select priority...' })}
                        disabled={isLoadingPriorities}
                    />
                </div>
            </Dialog>
        </>
    );
}
