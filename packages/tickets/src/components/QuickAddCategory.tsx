'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getAllBoards } from '../actions/board-actions/boardActions';
import { createCategory } from '../actions/ticketCategoryActions';
import type { IBoard, ITicketCategory } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

export interface QuickAddCategoryProps {
  isOpen: boolean;
  onClose: () => void;
  onCategoryCreated: (category: ITicketCategory) => void;
  preselectedBoardId?: string;
  categories?: ITicketCategory[];
  boards?: IBoard[];
}

type QuickAddCategoryFormData = {
  category_name: string;
  board_id: string;
  parent_category: string;
};

const defaultFormData = (preselectedBoardId?: string): QuickAddCategoryFormData => ({
  category_name: '',
  board_id: preselectedBoardId || '',
  parent_category: '',
});

export default function QuickAddCategory({
  isOpen,
  onClose,
  onCategoryCreated,
  preselectedBoardId,
  categories = [],
  boards,
}: QuickAddCategoryProps) {
  const { t } = useTranslation('features/tickets');
  const [formData, setFormData] = useState<QuickAddCategoryFormData>(defaultFormData(preselectedBoardId));
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fetchedBoards, setFetchedBoards] = useState<IBoard[]>([]);
  const [isLoadingBoards, setIsLoadingBoards] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setFormData(defaultFormData(preselectedBoardId));
      setError(null);
      setIsSubmitting(false);
      return;
    }

    setFormData((currentFormData) => ({
      ...currentFormData,
      board_id: preselectedBoardId || currentFormData.board_id,
    }));
    setError(null);
  }, [isOpen, preselectedBoardId]);

  useEffect(() => {
    if (!isOpen || boards) {
      return;
    }

    const loadBoards = async () => {
      try {
        setIsLoadingBoards(true);
        const allBoards = await getAllBoards();
        setFetchedBoards(Array.isArray(allBoards) ? allBoards : []);
      } catch (loadError) {
        console.error('Error fetching boards for QuickAddCategory:', loadError);
        setError(t('errors.loadBoardsFailed', 'Failed to load boards'));
      } finally {
        setIsLoadingBoards(false);
      }
    };

    void loadBoards();
  }, [boards, isOpen, t]);

  const availableBoards = useMemo(() => {
    const sourceBoards = boards || fetchedBoards;
    return sourceBoards.filter((board) => !board.is_inactive && board.category_type !== 'itil');
  }, [boards, fetchedBoards]);

  const resolvedBoardId = preselectedBoardId || formData.board_id;

  const parentCategoryOptions = useMemo(() => {
    const topLevelCategories = categories.filter((category) => !category.parent_category);
    const matchingCategories = resolvedBoardId
      ? topLevelCategories.filter((category) => category.board_id === resolvedBoardId)
      : topLevelCategories;

    return [
      { value: 'none', label: t('settings.categories.noneTopLevelCategory', 'None (top-level category)') },
      ...matchingCategories.map((category) => ({
        value: category.category_id,
        label: resolvedBoardId
          ? category.category_name
          : `${category.category_name} (${availableBoards.find((board) => board.board_id === category.board_id)?.board_name || t('settings.categories.noBoard', 'No board')})`,
      })),
    ];
  }, [availableBoards, categories, resolvedBoardId, t]);

  useEffect(() => {
    if (!formData.parent_category) {
      return;
    }

    const parentCategory = categories.find((category) => category.category_id === formData.parent_category);
    if (!parentCategory) {
      setFormData((currentFormData) => ({
        ...currentFormData,
        parent_category: '',
      }));
      return;
    }

    const parentBoardId = parentCategory.board_id || '';
    if (resolvedBoardId && parentBoardId && parentBoardId !== resolvedBoardId) {
      setFormData((currentFormData) => ({
        ...currentFormData,
        parent_category: '',
      }));
      return;
    }

    if (!preselectedBoardId && parentBoardId && formData.board_id !== parentBoardId) {
      setFormData((currentFormData) => ({
        ...currentFormData,
        board_id: parentBoardId,
      }));
    }
  }, [categories, formData.board_id, formData.parent_category, preselectedBoardId, resolvedBoardId]);

  const handleClose = () => {
    setFormData(defaultFormData(preselectedBoardId));
    setError(null);
    setIsSubmitting(false);
    onClose();
  };

  const trimmedName = formData.category_name.trim();
  const parentCategory = formData.parent_category
    ? categories.find((category) => category.category_id === formData.parent_category)
    : undefined;
  const boardId = preselectedBoardId || parentCategory?.board_id || formData.board_id;

  const handleSubmit = async () => {
    try {
      setIsSubmitting(true);
      setError(null);
      const createdCategory = await createCategory({
        category_name: trimmedName,
        display_order: 0,
        board_id: boardId,
        parent_category: formData.parent_category || undefined,
      });
      if (isReturnedActionError(createdCategory)) {
        setError(getErrorMessage(createdCategory));
        return;
      }

      toast.success(t('settings.categories.createSuccess', 'Category created successfully'));
      onCategoryCreated(createdCategory);
      handleClose();
    } catch (submitError) {
      console.error('Error creating category:', submitError);
      setError(t('errors.createCategoryFailed', 'Failed to create category'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const shouldShowBoardSelector = !preselectedBoardId && !formData.parent_category;

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={t('settings.categories.newCategory', 'New category')}
      footer={
        <FormActions
          id="quick-add-category"
          saveId="quick-add-category-submit"
          form="quick-add-category-form"
          mode="create"
          isSaving={isSubmitting}
          onCancel={handleClose}
        />
      }
    >
      <Form id="quick-add-category-form" onSubmit={() => void handleSubmit()} error={error}>
        <FormField
          label={t('settings.categories.categoryName', 'Category name')}
          required
          error={trimmedName ? null : t('validation.category.nameRequired', 'Enter a category name.')}
        >
          <Input
            id="quick-add-category-name"
            value={formData.category_name}
            onChange={(event) => {
              setFormData((currentFormData) => ({
                ...currentFormData,
                category_name: event.target.value,
              }));
            }}
            placeholder={t('settings.categories.enterCategoryName', 'Enter category name')}
          />
        </FormField>

        {shouldShowBoardSelector && (
          <FormField
            label={t('fields.board', 'Board')}
            required
            help={t('settings.categories.boardRequiredHelp', 'Required for top-level categories')}
            error={boardId ? null : t('validation.category.boardRequiredForTopLevel', 'Select a board, or a parent category.')}
          >
            <CustomSelect
              value={formData.board_id}
              onValueChange={(value) => {
                setFormData((currentFormData) => ({
                  ...currentFormData,
                  board_id: value,
                  parent_category: currentFormData.parent_category
                    ? (categories.find((category) => category.category_id === currentFormData.parent_category)?.board_id === value
                      ? currentFormData.parent_category
                      : '')
                    : '',
                }));
              }}
              options={availableBoards.map((board) => ({
                value: board.board_id || '',
                label: board.board_name || '',
              }))}
              placeholder={isLoadingBoards
                ? t('settings.categories.loadingBoards', 'Loading boards…')
                : t('settings.categories.selectBoard', 'Select a board')}
            />
          </FormField>
        )}

        <FormField
          label={t('settings.categories.parentCategory', 'Parent category')}
          help={resolvedBoardId
            ? t(
                'settings.categories.parentHelpWithBoard',
                'Select a parent to create a subcategory, or leave empty for top-level'
              )
            : t(
                'settings.categories.parentHelpWithoutBoard',
                'Select a board first, or pick a parent category to inherit its board'
              )}
        >
          <CustomSelect
            value={formData.parent_category || 'none'}
            onValueChange={(value) => {
              const parentCategoryId = value === 'none' ? '' : value;
              const parentCategory = categories.find((category) => category.category_id === parentCategoryId);
              setFormData((currentFormData) => ({
                ...currentFormData,
                parent_category: parentCategoryId,
                board_id: preselectedBoardId || parentCategory?.board_id || currentFormData.board_id,
              }));
            }}
            options={parentCategoryOptions}
            placeholder={t('settings.categories.selectParentCategory', 'Select parent category')}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
