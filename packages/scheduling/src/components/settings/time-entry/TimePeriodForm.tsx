// TimePeriodForm.tsx
'use client';

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect, useReducer } from 'react';
import Link from 'next/link';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Button } from '@alga-psa/ui/components/Button';
import { createTimePeriod, updateTimePeriod, deleteTimePeriod } from '@alga-psa/scheduling/actions/timePeriodsActions';
import { ITimePeriodSettings, ITimePeriodView } from '@alga-psa/types';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { toPlainDate } from '@alga-psa/core';
import { TimePeriodSuggester } from '../../../lib/timePeriodSuggester';
import { Temporal } from '@js-temporal/polyfill';
import {
    exclusiveEndToLastIncludedDay,
    toDialogDates,
    toStoredPeriod,
    validateDialogPeriod,
} from '../../../lib/timePeriodDisplay';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TimePeriodPermissions } from './useTimePeriodPermissions';

const isTimePeriodActionError = (
    value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
    isActionMessageError(value) || isActionPermissionError(value);

// Helper to convert Temporal.PlainDate to Date (for DatePicker)
function plainDateToDate(plainDate: Temporal.PlainDate | null): Date | undefined {
    if (!plainDate) return undefined;
    return new Date(plainDate.year, plainDate.month - 1, plainDate.day);
}

// Helper to convert Date to Temporal.PlainDate
function dateToPlainDate(date: Date | undefined): Temporal.PlainDate | null {
    if (!date) return null;
    return Temporal.PlainDate.from({
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate()
    });
}

interface TimePeriodFormProps {
    isOpen: boolean;
    onClose: () => void;
    onTimePeriodCreated: (newPeriod: ITimePeriodView) => void;
    onTimePeriodDeleted?: () => void;
    settings: ITimePeriodSettings[] | null;
    existingTimePeriods: ITimePeriodView[];
    selectedPeriod?: ITimePeriodView | null;
    mode?: 'create' | 'edit';
    /** `time_period` permissions of the viewer; without them the dialog is read-only. */
    permissions: TimePeriodPermissions;
}

const TimePeriodForm: React.FC<TimePeriodFormProps> = (props) => {
    const { t } = useTranslation(['msp/settings', 'common']);
    const {
        isOpen,
        onClose,
        onTimePeriodCreated,
        onTimePeriodDeleted,
        settings,
        existingTimePeriods,
        selectedPeriod,
        mode = 'create',
        permissions
    } = props;
    const canSave = mode === 'edit' ? permissions.update : permissions.create;
    // Define the form state interface
    interface FormState {
        startDate: Temporal.PlainDate | null;
        // Last day INCLUDED in the period (stored end_date is exclusive; see timePeriodDisplay)
        lastDay: Temporal.PlainDate | null;
        error: string | null;
        // The "no settings yet" branch shows an extra link. Carried as a code because the
        // message it used to be compared against stops being that sentence once translated.
        errorCode: 'NO_SETTINGS' | null;
    }

    // Define the initial form state
    const initialFormState: FormState = {
        startDate: null,
        lastDay: null,
        error: null,
        errorCode: null
    };

    // Define action types
    type FormAction =
        | { type: 'INITIALIZE_EDIT_MODE', payload: { selectedPeriod: ITimePeriodView } }
        | { type: 'INITIALIZE_CREATE_MODE', payload: { settings: ITimePeriodSettings[], existingTimePeriods: ITimePeriodView[] } }
        | { type: 'SET_ERROR', payload: { message: string | null; code?: 'NO_SETTINGS' } }
        | { type: 'SET_START_DATE', payload: Temporal.PlainDate | null }
        | { type: 'SET_END_DATE', payload: Temporal.PlainDate | null }
        | { type: 'RESET' };

    // Define the reducer function
    const formReducer = (state: FormState, action: FormAction): FormState => {
        switch (action.type) {
            case 'INITIALIZE_EDIT_MODE':
                const period = action.payload.selectedPeriod;
                return {
                    ...(period.end_date
                        ? toDialogDates({ start_date: period.start_date, end_date: period.end_date })
                        : { startDate: toPlainDate(period.start_date), lastDay: null }),
                    error: null,
                    errorCode: null
                };
            case 'INITIALIZE_CREATE_MODE':
                const { settings, existingTimePeriods } = action.payload;
                // Convert view types to model types for the suggester
                // If end_date is null/undefined, use start_date as fallback to satisfy ITimePeriod interface
                const modelPeriods = existingTimePeriods.map(period => {
                    const startDate = toPlainDate(period.start_date);
                    return {
                        ...period,
                        start_date: startDate,
                        end_date: period.end_date ? toPlainDate(period.end_date) : startDate
                    };
                });
                // Get suggestion for new time period
                const suggestion = TimePeriodSuggester.suggestNewTimePeriod(settings, modelPeriods);

                if (!suggestion.success || !suggestion.data) {
                    return {
                        ...initialFormState,
                        // The suggester is a pure library, so it names its failure with a key
                        // rather than trusting the sentence to survive translation.
                        error: suggestion.errorKey
                            ? t(suggestion.errorKey)
                            : suggestion.error || t('timeEntry.periods.errors.suggest'),
                        errorCode: suggestion.errorKey ? 'NO_SETTINGS' : null
                    };
                }

                const { start_date: suggestedStart, end_date: suggestedEnd } = suggestion.data;

                return {
                    ...(suggestedEnd
                        ? toDialogDates({ start_date: suggestedStart, end_date: suggestedEnd })
                        : { startDate: toPlainDate(suggestedStart), lastDay: null }),
                    error: null,
                    errorCode: null
                };
            case 'SET_ERROR':
                return {
                    ...state,
                    error: action.payload.message,
                    errorCode: action.payload.code ?? null
                };
            case 'SET_START_DATE':
                return {
                    ...state,
                    startDate: action.payload
                };
            case 'SET_END_DATE':
                return {
                    ...state,
                    lastDay: action.payload
                };
            case 'RESET':
                return initialFormState;
            default:
                return state;
        }
    };

    // Use the reducer
    const [formState, dispatch] = useReducer(formReducer, initialFormState);
    const { startDate, lastDay, error, errorCode } = formState;

    // Additional state that doesn't need to be part of the reducer
    const [override, setOverride] = useState<boolean>(false);
    const [noEndDate, setNoEndDate] = useState<boolean>(false);
    const [savingPeriod, setSavingPeriod] = useState(false);
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

    // Use useEffect to initialize the form state based on props
    useEffect(() => {
        if (mode === 'edit' && selectedPeriod) {
            dispatch({
                type: 'INITIALIZE_EDIT_MODE',
                payload: { selectedPeriod }
            });
        } else if (settings) {
            dispatch({
                type: 'INITIALIZE_CREATE_MODE',
                payload: { settings, existingTimePeriods }
            });
        } else {
            dispatch({ type: 'RESET' });
            dispatch({
                type: 'SET_ERROR',
                payload: { message: t('timeEntry.periods.errors.noSettings'), code: 'NO_SETTINGS' }
            });
        }
    }, [mode, selectedPeriod, settings, existingTimePeriods]);

    // Handle start date change from DatePicker
    const handleStartDateChange = (date: Date | undefined) => {
        const newStartDate = dateToPlainDate(date);
        dispatch({ type: 'SET_START_DATE', payload: newStartDate });

        // Auto-calculate end date if not in override mode
        if (settings && !override && newStartDate) {
            try {
                // calculateEndDate returns the exclusive (stored) end; the picker shows the last included day
                const exclusiveEnd = TimePeriodSuggester.calculateEndDate(newStartDate, settings[0]);
                dispatch({ type: 'SET_END_DATE', payload: exclusiveEndToLastIncludedDay(exclusiveEnd) });
            } catch {
                dispatch({ type: 'SET_END_DATE', payload: null });
            }
        }
    };

    // Handle end date change from DatePicker
    const handleEndDateChange = (date: Date | undefined) => {
        dispatch({ type: 'SET_END_DATE', payload: dateToPlainDate(date) });
    };

    const handleSubmit = async () => {
        if (!settings) {
            dispatch({
                type: 'SET_ERROR',
                payload: { message: t('timeEntry.periods.errors.settingsRequired') }
            });
            return;
        }

        try {
            // Client-side validations
            const validationError = validateDialogPeriod(
                { startDate, lastDay },
                existingTimePeriods,
                mode === 'edit' ? selectedPeriod?.period_id : undefined
            );
            if (validationError) {
                const messageKey = {
                    startDateRequired: 'timeEntry.periods.errors.startDateRequired',
                    startAfterEnd: 'timeEntry.periods.errors.startBeforeEnd',
                    overlap: 'timeEntry.periods.errors.overlap',
                }[validationError];
                dispatch({ type: 'SET_ERROR', payload: { message: t(messageKey) } });
                return;
            }

            // startDate is non-null after validation. "No End Date" is unsupported by storage
            // (kept as-is: lastDay! throws and surfaces via the catch below).
            const storedPeriod = toStoredPeriod({ startDate: startDate!, lastDay: lastDay! });

            let updatedPeriod;
            if (mode === 'edit' && selectedPeriod?.period_id) {
                // Update existing period - pass string dates (server converts to Temporal)
                const modelPeriod = await updateTimePeriod(selectedPeriod.period_id, storedPeriod);
                if (isTimePeriodActionError(modelPeriod)) {
                    dispatch({
                        type: 'SET_ERROR',
                        payload: { message: getErrorMessage(modelPeriod) }
                    });
                    return;
                }
                // Convert model type to view type
                updatedPeriod = {
                    ...modelPeriod,
                    start_date: modelPeriod.start_date.toString(),
                    end_date: modelPeriod.end_date.toString()
                };
            } else {
                // Create new period - pass string dates (server converts to Temporal)
                const modelPeriod = await createTimePeriod(storedPeriod);
                if (isTimePeriodActionError(modelPeriod)) {
                    dispatch({
                        type: 'SET_ERROR',
                        payload: { message: getErrorMessage(modelPeriod) }
                    });
                    return;
                }
                // Convert model type to view type
                updatedPeriod = {
                    ...modelPeriod,
                    start_date: modelPeriod.start_date.toString(),
                    end_date: modelPeriod.end_date.toString()
                };
            }

            onTimePeriodCreated(updatedPeriod);
            onClose();
        } catch (err) {
            if (err instanceof Error) {
                if (err.message === 'The new time period overlaps with an existing period.') {
                    dispatch({
                        type: 'SET_ERROR',
                        payload: { message: t('timeEntry.periods.errors.overlapRetry') }
                    });
                } else {
                    dispatch({
                        type: 'SET_ERROR',
                        payload: { message: err.message || t('timeEntry.periods.errors.create') }
                    });
                }
            } else {
                dispatch({
                    type: 'SET_ERROR',
                    payload: { message: t('timeEntry.periods.errors.unexpected') }
                });
            }
        }
    }

    const canDelete = mode === 'edit' && selectedPeriod && permissions.delete;
    const deleteButton = canDelete && (
                <Button
                    id='delete-period-button'
                    variant="destructive"
                    onClick={() => setShowDeleteConfirm(true)}
                >
                    {t('timeEntry.periods.form.deletePeriod')}
                </Button>
    );
    const mainFooter = settings && (canSave ? (
        <FormActions
            id="time-period"
            isSaving={savingPeriod}
            form="time-period-form"
            cancelId="close-button"
            saveId="submit-button"
            onCancel={onClose}
            mode={mode === 'create' ? 'create' : 'edit'}
            extra={deleteButton}
        />
    ) : deleteButton);

    const deleteFooter = (
        <div className="flex justify-end space-x-2">
            <Button
                id="cancel-delete-button"
                variant="outline"
                onClick={() => setShowDeleteConfirm(false)}
            >
                {t('common:actions.cancel')}
            </Button>
            <Button
                id="confirm-delete-button"
                variant="destructive"
                onClick={async () => {
                    try {
                        if (selectedPeriod?.period_id) {
                            const result = await deleteTimePeriod(selectedPeriod.period_id);
                            if (isTimePeriodActionError(result)) {
                                dispatch({
                                    type: 'SET_ERROR',
                                    payload: { message: getErrorMessage(result) }
                                });
                                setShowDeleteConfirm(false);
                                return;
                            }
                            setShowDeleteConfirm(false);
                            onTimePeriodDeleted?.();
                            onClose();
                        }
                    } catch (err) {
                        dispatch({
                            type: 'SET_ERROR',
                            payload: { message: err instanceof Error ? err.message : t('timeEntry.periods.errors.delete') }
                        });
                    }
                }}
            >
                {t('common:actions.delete')}
            </Button>
        </div>
    );

    return (
        <Dialog
            isOpen={isOpen}
            onClose={onClose}
            title={mode === 'create' ? t('timeEntry.periods.form.createTitle') : t('timeEntry.periods.form.editTitle')}
            footer={mainFooter}
        >
            <Form id="time-period-form" onSubmit={async () => {
              if (savingPeriod || !canSave || !settings) return;
              setSavingPeriod(true);
              try {
                await handleSubmit();
              } finally {
                setSavingPeriod(false);
              }
            }}>
                {error && (
                    <div className="text-red-600 mb-head">
                        {error}
                        {errorCode === 'NO_SETTINGS' && (
                            <>
                                {' '}
                                <Link href="/msp/settings?tab=time-entry" className="underline text-blue-600 hover:text-blue-800">
                                    {t('timeEntry.periods.form.checkSettingsLink')}
                                </Link>
                            </>
                        )}
                    </div>
                )}
                {settings ? (
                    <>
                        {mode === 'create' && (
                            <div className="mb-block">
                                <p>{t('timeEntry.periods.form.suggestion')}</p>
                                {settings[0] && (
                                    <p>
                                        {t('timeEntry.periods.form.frequency', {
                                            value: settings[0].frequency,
                                            unit: t(`timeEntry.timePeriods.units.${settings[0].frequency_unit}`)
                                        })}
                                    </p>
                                )}
                            </div>
                        )}
                        {canSave && (
                            <div className="mb-field">
                                <FormField layout="inline" label={t('timeEntry.periods.form.overrideDates')}>
                                  <Checkbox
                                    checked={override}
                                    onChange={(e) => setOverride(e.target.checked)}
                                />
                                </FormField>
                            </div>
                        )}
                        <FormField label={t('timeEntry.periods.form.startDate')} required error={!startDate ? t('timeEntry.periods.errors.startDateRequired') : null}>
                          <DatePicker
                                id="time-period-start-date-picker"
                                value={plainDateToDate(startDate)}
                                onChange={handleStartDateChange}
                                disabled={!override}
                                placeholder={t('timeEntry.periods.form.startDatePlaceholder')}
                            />
                        </FormField>
                        <div className="mb-field">
                            {canSave && (
                                <div className="mb-field">
                                    <FormField layout="inline" label={t('timeEntry.periods.form.noEndDate')}>
                                      <Checkbox
                                        checked={noEndDate}
                                        onChange={(e) => {
                                            setNoEndDate(e.target.checked);
                                            if (e.target.checked) {
                                                dispatch({ type: 'SET_END_DATE', payload: null });
                                            }
                                        }}
                                    />
                                    </FormField>
                                </div>
                            )}
                            {!noEndDate && (
                                <>
                                    <FormField label={t('timeEntry.periods.form.endDate')} help={t('timeEntry.periods.form.endDateHelp')}>
                                      <DatePicker
                                        id="time-period-end-date-picker"
                                        value={plainDateToDate(lastDay)}
                                        onChange={handleEndDateChange}
                                        disabled={!override}
                                        placeholder={t('timeEntry.periods.form.endDatePlaceholder')}
                                    />
                                    </FormField>
                                </>
                            )}
                        </div>

                        {/* Delete Confirmation Dialog */}
                        <Dialog
                            isOpen={showDeleteConfirm}
                            onClose={() => setShowDeleteConfirm(false)}
                            title={t('timeEntry.periods.form.confirmDeleteTitle')}
                            width="small"
                            footer={deleteFooter}
                        >
                            <div>
                                <p className="mb-block">{t('timeEntry.periods.form.confirmDeleteBody')}</p>
                            </div>
                        </Dialog>
                    </>
                ) : null}
            </Form>
        </Dialog>
    );
};

export default TimePeriodForm;
